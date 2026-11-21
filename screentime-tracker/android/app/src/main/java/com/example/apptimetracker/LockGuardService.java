package com.example.apptimetracker;

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import java.text.DateFormat;
import java.util.Date;

/**
 * Keeps the phone locked after the timer ends. While a timer or a lock is active it:
 *  - locks the phone again each time the student unlocks it (the "user present" broadcast), and
 *  - checks every 30 seconds as a backup.
 * It shows a permanent notification, which Android requires for this kind of service.
 */
public class LockGuardService extends Service {
    private static final int NOTIFICATION_ID = 3001;
    private static final String CHANNEL = "lock_guard";
    private static final long TICK_MS = 30_000L;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private BroadcastReceiver unlockReceiver;

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (check()) handler.postDelayed(this, TICK_MS);
        }
    };

    /** Start while the app is on screen: Android restricts starting this later from the background. */
    static void start(Context c) {
        Intent i = new Intent(c, LockGuardService.class);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i);
        else c.startService(i);
    }

    static void stop(Context c) {
        c.stopService(new Intent(c, LockGuardService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Notification n = buildNotification();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MANIFEST);
        } else {
            startForeground(NOTIFICATION_ID, n);
        }

        if (unlockReceiver == null) {
            unlockReceiver = new BroadcastReceiver() {
                @Override public void onReceive(Context context, Intent i) {
                    check(); // re-lock at once if we are in the lock period
                }
            };
            IntentFilter filter = new IntentFilter(Intent.ACTION_USER_PRESENT);
            if (Build.VERSION.SDK_INT >= 33) registerReceiver(unlockReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            else registerReceiver(unlockReceiver, filter);
        }

        handler.removeCallbacks(tick);
        handler.post(tick);
        return START_STICKY; // if Android stops the service, it starts it again
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(tick);
        if (unlockReceiver != null) {
            try { unregisterReceiver(unlockReceiver); } catch (IllegalArgumentException ignored) { }
            unlockReceiver = null;
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    /**
     * Locks the phone if the lock period is on and the phone is unlocked.
     *
     * @return false when there is nothing left to guard and the service has stopped itself
     */
    @SuppressWarnings("deprecation")
    private boolean check() {
        long now = System.currentTimeMillis();
        boolean timerRunning = TimerManager.endTime(this) > now;
        long until = TimerManager.lockUntil(this);

        if (!timerRunning && until <= now) {
            TimerManager.clearLock(this);
            stopForeground(true);
            stopSelf();
            return false;
        }

        if (!timerRunning && LockAdminReceiver.isActive(this)) {
            KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            if (km != null && !km.isKeyguardLocked()) LockAdminReceiver.lockNow(this);
        }

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIFICATION_ID, buildNotification());
        return true;
    }

    private Notification buildNotification() {
        long now = System.currentTimeMillis();
        long end = TimerManager.endTime(this);
        boolean timerRunning = end > now;
        long shown = timerRunning ? end : TimerManager.lockUntil(this);
        String time = DateFormat.getTimeInstance(DateFormat.SHORT).format(new Date(shown));
        String text = timerRunning ? "Timer running. The phone locks at " + time
                : "Phone locked until " + time;

        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.createNotificationChannel(new NotificationChannel(
                        CHANNEL, "Lock helper", NotificationManager.IMPORTANCE_LOW));
            }
            b = new Notification.Builder(this, CHANNEL);
        } else {
            b = new Notification.Builder(this);
        }
        return b.setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("App Time Tracker")
                .setContentText(text)
                .setOngoing(true)
                .build();
    }
}
