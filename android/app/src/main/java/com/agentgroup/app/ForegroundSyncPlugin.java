package com.agentgroup.app;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "ForegroundSync")
public class ForegroundSyncPlugin extends Plugin {
    @PluginMethod
    public void start(PluginCall call) {
        String hubUrl = call.getString("hubUrl", "").trim();
        if (hubUrl.isEmpty()) {
            call.reject("缺少 hubUrl");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && getContext().checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            getActivity().requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 43002);
        }
        Intent intent = new Intent(getContext(), NotificationService.class);
        intent.putExtra("hubUrl", hubUrl);
        ContextCompat.startForegroundService(getContext(), intent);
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getContext().stopService(new Intent(getContext(), NotificationService.class));
        call.resolve();
    }

    @PluginMethod
    public void isRunning(PluginCall call) {
        JSObject result = new JSObject();
        result.put("running", NotificationService.isRunning());
        result.put("connected", NotificationService.isConnected());
        result.put("lastError", NotificationService.getLastError());
        result.put("lastEventAt", NotificationService.getLastEventAt());
        call.resolve(result);
    }

    @PluginMethod
    public void testNotification(PluginCall call) {
        NotificationService.postTestNotification(getContext());
        call.resolve();
    }
}
