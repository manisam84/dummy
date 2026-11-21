package com.example.apptimetracker;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * After a restart, a timer or lock that was still running is picked up again:
 * the alarm is set again and the lock helper is restarted.
 * Whether Android lets the helper start at boot depends on the version and is not verified.
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;

        long now = System.currentTimeMillis();
        long end = TimerManager.endTime(context);
        long lockUntil = TimerManager.lockUntil(context);

        if (end > now) TimerManager.schedule(context, end); // the alarm is lost on a restart

        if (lockUntil > now) {
            try {
                LockGuardService.start(context);
            } catch (RuntimeException ignored) { }
        }
    }
}
