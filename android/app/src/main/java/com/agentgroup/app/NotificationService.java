package com.agentgroup.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;

import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okio.BufferedSource;

/**
 * Android 前台服务：保持一条到 Hub /api/events 的 SSE 长连接，
 * 收到 Agent 回复 / 审批 / 澄清 / 提案 / P0-P1 提醒时发本地通知。
 * 不依赖 Google 服务；手机需要保持 Tailscale 连接。
 */
public class NotificationService extends Service {
    private static final String TAG = "AgentGroupSync";
    private static final String CHANNEL_ONGOING = "agent-group-sync";
    private static final String CHANNEL_MESSAGES = "agent-group-messages";
    private static final int ONGOING_ID = 43001;

    private static volatile boolean running = false;
    private static volatile boolean connected = false;
    private static volatile String lastError = "";
    private static volatile long lastEventAt = 0;
    private volatile boolean stopped = false;
    private volatile String hubUrl = "";
    private Thread worker;
    private OkHttpClient client;

    public static boolean isRunning() {
        return running;
    }

    public static boolean isConnected() {
        return connected;
    }

    public static String getLastError() {
        return lastError;
    }

    public static long getLastEventAt() {
        return lastEventAt;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannels();
        client = new OkHttpClient.Builder()
                .connectTimeout(20, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .retryOnConnectionFailure(true)
                .protocols(java.util.Collections.singletonList(okhttp3.Protocol.HTTP_1_1))
                .build();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getStringExtra("hubUrl") != null) {
            hubUrl = intent.getStringExtra("hubUrl").replaceAll("/+$", "");
        }
        startForegroundCompat();
        if (!running) {
            running = true;
            stopped = false;
            worker = new Thread(this::connectLoop, "agent-group-sse");
            worker.start();
        }
        return START_STICKY;
    }

    private void startForegroundCompat() {
        Notification notification = ongoingNotification("后台保持连接，接收 Agent 回复与审批提醒");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceCompat.startForeground(
                    this, ONGOING_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(ONGOING_ID, notification);
        }
    }

    private Notification ongoingNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent pending = PendingIntent.getActivity(
                this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, CHANNEL_ONGOING)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("Agent 群")
                .setContentText(text)
                .setOngoing(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(pending)
                .build();
    }

    private void updateOngoing(String text) {
        try {
            NotificationManagerCompat.from(this).notify(ONGOING_ID, ongoingNotification(text));
        } catch (SecurityException ignored) {
            // 通知权限被关闭
        }
    }

    private void connectLoop() {
        long backoff = 1000L;
        while (!stopped) {
            if (hubUrl.isEmpty()) {
                sleepQuietly(2000);
                continue;
            }
            updateOngoing("正在连接 Hub…");
            Request request = new Request.Builder()
                    .url(hubUrl + "/api/events")
                    .header("Accept", "text/event-stream")
                    .header("User-Agent", "AgentGroupAndroid/1.0")
                    .build();
            try (Response response = client.newCall(request).execute()) {
                if (!response.isSuccessful() || response.body() == null) {
                    throw new IOException("HTTP " + response.code());
                }
                connected = true;
                lastError = "";
                backoff = 1000L;
                updateOngoing("已连接 Hub，等待消息");
                BufferedSource source = response.body().source();
                StringBuilder data = null;
                String line;
                while (!stopped && (line = source.readUtf8Line()) != null) {
                    if (line.isEmpty()) {
                        if (data != null) {
                            handleEvent(data.toString());
                            data = null;
                        }
                    } else if (line.startsWith("data:")) {
                        String chunk = line.substring(5).trim();
                        if (data == null) data = new StringBuilder(chunk);
                        else data.append('\n').append(chunk);
                    }
                }
                connected = false;
                lastError = "连接已关闭";
            } catch (Exception err) {
                connected = false;
                lastError = err.getMessage() == null ? err.getClass().getSimpleName() : err.getMessage();
                if (stopped) break;
                Log.w(TAG, "SSE 连接失败：" + lastError);
                updateOngoing("重连中：" + lastError);
            }
            sleepQuietly(backoff);
            backoff = Math.min(backoff * 2, 30_000L);
        }
    }

    private void sleepQuietly(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    private void handleEvent(String json) {
        try {
            lastEventAt = System.currentTimeMillis();
            JSONObject wrapper = new JSONObject(json);
            String roomId = wrapper.optString("roomId", "");
            JSONObject event = wrapper.optJSONObject("event");
            if (event == null) return;
            String type = event.optString("type", "");
            switch (type) {
                case "message_end": {
                    JSONObject message = event.optJSONObject("message");
                    if (message == null) return;
                    if (!"agent".equals(message.optString("senderType"))) return;
                    String body = message.optString("content", "").trim();
                    if (body.isEmpty()) body = "[图片]";
                    notifyMessage(
                            message.optString("senderName", "Agent"),
                            body,
                            roomId,
                            message.optString("id", ""));
                    break;
                }
                case "permission_request": {
                    JSONObject request = event.optJSONObject("request");
                    if (request == null) return;
                    notifyMessage(
                            "需要授权：" + request.optString("toolName", "工具"),
                            request.optString("reason", "CLI 正在等待你的允许"),
                            roomId,
                            request.optString("id", ""));
                    break;
                }
                case "clarification_request": {
                    JSONObject clarification = event.optJSONObject("clarification");
                    if (clarification == null) return;
                    notifyMessage(
                            "需要确认",
                            clarification.optString("question", "秘书在等待你的回答"),
                            roomId,
                            clarification.optString("id", ""));
                    break;
                }
                case "proposal_request": {
                    JSONObject proposal = event.optJSONObject("proposal");
                    if (proposal == null) return;
                    notifyMessage(
                            "新的行动提案",
                            proposal.optString("rationale", "等待你批准"),
                            roomId,
                            proposal.optString("id", ""));
                    break;
                }
                case "attention_update":
                case "proactive_message": {
                    JSONObject item = event.optJSONObject("item");
                    if (item == null) return;
                    String priority = item.optString("priority", "");
                    if (!"P0".equals(priority) && !"P1".equals(priority)) return;
                    notifyMessage(
                            priority + " · " + item.optString("title", "提醒"),
                            item.optString("detail", item.optString("reason", "")),
                            item.optString("roomId", roomId),
                            item.optString("id", ""));
                    break;
                }
                default:
                    break;
            }
        } catch (Exception err) {
            Log.w(TAG, "解析事件失败：" + err.getMessage());
        }
    }

    private void notifyMessage(String title, String body, String roomId, String key) {
        Intent open = new Intent(this, MainActivity.class);
        open.putExtra("roomId", roomId);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pending = PendingIntent.getActivity(
                this,
                Math.abs(key.hashCode()),
                open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_MESSAGES)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(body.length() > 160 ? body.substring(0, 160) + "…" : body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(pending)
                .build();
        try {
            NotificationManagerCompat.from(this).notify(Math.abs(key.hashCode()), notification);
        } catch (SecurityException ignored) {
            Log.w(TAG, "没有通知权限");
        }
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel ongoing = new NotificationChannel(
                CHANNEL_ONGOING, "后台连接", NotificationManager.IMPORTANCE_LOW);
        ongoing.setDescription("保持与 Agent 群 Hub 的连接");
        NotificationChannel messages = new NotificationChannel(
                CHANNEL_MESSAGES, "Agent 消息与审批", NotificationManager.IMPORTANCE_HIGH);
        messages.setDescription("Agent 回复、审批、澄清与提案提醒");
        manager.createNotificationChannel(ongoing);
        manager.createNotificationChannel(messages);
    }

    /** 设置页「测试」：发一条本地通知，验证权限与通知渠道 */
    public static void postTestNotification(android.content.Context context) {
        Intent open = new Intent(context, MainActivity.class);
        PendingIntent pending = PendingIntent.getActivity(
                context, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new NotificationCompat.Builder(context, CHANNEL_MESSAGES)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("Agent 群测试通知")
                .setContentText("如果你看到这条通知，Android 本地通知正常。")
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(pending)
                .build();
        try {
            NotificationManagerCompat.from(context).notify(43003, notification);
        } catch (SecurityException ignored) {
            Log.w(TAG, "没有通知权限");
        }
    }

    @Override
    public void onDestroy() {
        stopped = true;
        running = false;
        if (worker != null) worker.interrupt();
        if (client != null) client.dispatcher().executorService().shutdown();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
