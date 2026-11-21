package com.example.apptimetracker;

import android.app.admin.DeviceAdminReceiver;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;

/**
 * The device-administrator component. It gives the app one permission: locking the screen
 * (see res/xml/device_admin.xml). While it is active, Android does not let the app be uninstalled
 * until the administrator is switched off in Settings.
 */
public class LockAdminReceiver extends DeviceAdminReceiver {

    static ComponentName component(Context c) {
        return new ComponentName(c, LockAdminReceiver.class);
    }

    /** True when the user has switched this app on as a device administrator. */
    static boolean isActive(Context c) {
        DevicePolicyManager dpm = (DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
        return dpm != null && dpm.isAdminActive(component(c));
    }

    /** Locks the screen now. Does nothing if the administrator is not active. */
    static void lockNow(Context c) {
        DevicePolicyManager dpm = (DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
        if (dpm == null) return;
        try {
            dpm.lockNow();
        } catch (SecurityException ignored) {
            // The administrator was switched off in the meantime.
        }
    }
}
