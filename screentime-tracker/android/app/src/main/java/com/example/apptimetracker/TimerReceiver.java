package com.example.apptimetracker;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Called by the alarm when the timer ends.
 * On a phone with the device administrator on and a lock set, it locks the phone.
 * Otherwise it shows the "Time is up" screen.
 */
public class TimerReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !TimerManager.ACTION_END.equals(intent.getAction())) return;

        long now = System.currentTimeMillis();
        long lockUntil = TimerManager.lockUntil(context);
        TimerManager.clear(context);

        if (lockUntil > now && LockAdminReceiver.isActive(context)) {
            LockAdminReceiver.lockNow(context);
            try {
                LockGuardService.start(context); // make sure the helper is running
            } catch (RuntimeException ignored) { }
            return;
        }

        // No lock: show the "Time is up" screen.
        TimerManager.clearLock(context);

        // Try to open the screen directly. Android may block this from the background
        // (it depends on the Android version and on "Display over other apps"), so also post
        // a notification that opens the same screen.
        try {
            context.startActivity(new Intent(context, TimeUpActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (RuntimeException ignored) { }
        Notifier.showTimeUp(context);
    }
}
