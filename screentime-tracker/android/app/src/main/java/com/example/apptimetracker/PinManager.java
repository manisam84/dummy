package com.example.apptimetracker;

import android.content.Context;

import java.security.MessageDigest;
import java.security.SecureRandom;

import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;

/**
 * The parent PIN: 4 to 8 digits, saved on the device only as a salted hash.
 * It protects starting a timer, releasing a lock, Sync settings, choosing apps and changing the PIN.
 * This is a deterrent, not strong security: anyone who can read the app's private files could try
 * every PIN.
 */
final class PinManager {
    private PinManager() { }

    static boolean hasPin(Context c) {
        return !Config.get(c, Config.PIN_HASH).isEmpty();
    }

    static boolean isValidFormat(String pin) {
        return pin != null && pin.matches("\\d{4,8}");
    }

    /** Saves a new PIN. Returns false if it is not 4 to 8 digits. */
    static boolean setPin(Context c, String pin) {
        if (!isValidFormat(pin)) return false;
        byte[] salt = new byte[16];
        new SecureRandom().nextBytes(salt);
        String hash = hash(pin, salt);
        if (hash == null) return false;
        Config.set(c, Config.PIN_SALT, hex(salt));
        Config.set(c, Config.PIN_HASH, hash);
        return true;
    }

    static boolean check(Context c, String pin) {
        if (!hasPin(c) || pin == null) return false;
        byte[] salt = unhex(Config.get(c, Config.PIN_SALT));
        String hash = hash(pin, salt);
        if (hash == null) return false;
        return MessageDigest.isEqual(hash.getBytes(), Config.get(c, Config.PIN_HASH).getBytes());
    }

    private static String hash(String pin, byte[] salt) {
        try {
            SecretKeyFactory f = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA1");
            return hex(f.generateSecret(new PBEKeySpec(pin.toCharArray(), salt, 10_000, 160)).getEncoded());
        } catch (Exception e) {
            return null;
        }
    }

    private static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder();
        for (byte b : bytes) sb.append(String.format("%02x", b));
        return sb.toString();
    }

    private static byte[] unhex(String s) {
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(s.substring(2 * i, 2 * i + 2), 16);
        }
        return out;
    }
}
