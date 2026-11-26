package com.agentgroup.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ForegroundSyncPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openRoom(intent);
    }

    private void openRoom(Intent intent) {
        String roomId = intent.getStringExtra("roomId");
        if (roomId == null || roomId.isEmpty() || getBridge() == null) return;
        String url = "https://localhost/?room=" + Uri.encode(roomId);
        getBridge().getWebView().post(() -> getBridge().getWebView().loadUrl(url));
    }
}
