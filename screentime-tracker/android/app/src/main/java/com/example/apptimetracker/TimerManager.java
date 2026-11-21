package com.example.apptimetracker;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/**
 * The countdown timer and the lock that follows it. It lives only on this device
 * (nothing goes to Firebase). The end time and the lock end time are saved in the settings,
 * and an alarm tells {@link TimerReceiver} when the time is up.
 */
final class TimerManager {
    private TimerManager() { }

    static final int MIN_MINUTES = 1;
    static final int MAX_MINUTES = 1440;
    static final int MAX_LOCK_MINUTES = 1440;
    static final int DEFAULT_LOCK_MINUTES = 60;
    static final String ACTION_END = "com.example.apptimetracker.TIMER_END";

    /** After the end time, wait this long for the alarm to arrive before calling the timer "missed". */
    private static final long MISSED_GRACE_MS = 120_000L;

    /** End time in milliseconds, or 0 when no timer is saved. */
    static long endTime(Context c) {
        return parse(Config.get(c, Config.TIMER_END));
    }

    /** When the lock ends in milliseconds, or 0 when there is no lock. */
    static long lockUntil(Context c) {
        return parse(Config.get(c, Config.LOCK_UNTIL));
    }

    private static long parse(String s) {
        try {
            return Long.parseLong(s);
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    static boolean isRunning(Context c) {
        return endTime(c) > System.currentTimeMillis();
    }

    /** True while the phone is in its lock period. */
    static boolean lockActive(Context c) {
        return lockUntil(c) > System.currentTimeMillis();
    }

    /** True when a timer was saved, its time is long past, and the alarm never cleared it. */
    static boolean wasMissed(Context c) {
        long end = endTime(c);
        return end > 0 && System.currentTimeMillis() > end + MISSED_GRACE_MS;
    }

    /** Forgets the timer's end time (the lock end time stays). */
    static void clear(Context c) {
        Config.set(c, Config.TIMER_END, "");
    }

    static void clearLock(Context c) {
        Config.set(c, Config.LOCK_UNTIL, "");
    }

    /**
     * Starts a timer. On a phone with the device administrator on and lockMinutes above 0,
     * the phone will lock when the timer ends and stay locked for lockMinutes.
     *
     * @return true if the alarm is exact; false if this device only allowed an approximate alarm,
     *         so the timer may end a little late
     */
    static boolean start(Context c, int minutes, int lockMinutes) {
        long end = System.currentTimeMillis() + minutes * 60_000L;
        Config.set(c, Config.TIMER_END, String.valueOf(end));

        boolean lock = lockMinutes > 0 && !Usage.isTv(c) && LockAdminReceiver.isActive(c);
        Config.set(c, Config.LOCK_UNTIL, lock ? String.valueOf(end + lockMinutes * 60_000L) : "");

        boolean exact = schedule(c, end);
        if (lock) {
            // Start the lock helper now, while the app is on screen.
            try {
                LockGuardService.start(c);
            } catch (RuntimeException ignored) { }
        }
        return exact;
    }

    /** Sets the alarm for the end time. Also used after a restart. */
    static boolean schedule(Context c, long end) {
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        PendingIntent whenDone = endIntent(c);
        PendingIntent showApp = PendingIntent.getActivity(c, 8, new Intent(c, MainActivity.class), flags());
        try {
            am.setAlarmClock(new AlarmManager.AlarmClockInfo(end, showApp), whenDone);
            return true;
        } catch (SecurityException e) {
            am.set(AlarmManager.RTC_WAKEUP, end, whenDone); // approximate: may be a little late
            return false;
        }
    }

    /** Ends the timer and the lock now. Only the parent (with the PIN) can reach this. */
    static void release(Context c) {
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        if (am != null) am.cancel(endIntent(c));
        clear(c);
        clearLock(c);
        LockGuardService.stop(c);
        Notifier.cancelTimeUp(c);
    }

    private static PendingIntent endIntent(Context c) {
        return PendingIntent.getBroadcast(c, 7,
                new Intent(c, TimerReceiver.class).setAction(ACTION_END), flags());
    }

    private static int flags() {
        return PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
    }
}
