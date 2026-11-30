package com.athena.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

/**
 * 첫 실행 권한 설정 화면: 위치 / 백그라운드 위치 / 알림을 스위치로 켜고 끈다.
 * - 켜기: 시스템 권한 요청 창을 띄운다. 이미 '다시 묻지 않음'으로 거부됐으면 앱 설정 화면을 연다.
 * - 끄기: 앱이 권한을 스스로 회수할 수 없으므로 앱 설정 화면을 연다.
 * - 스위치는 늘 실제 권한 상태를 보여 준다 (설정에서 돌아오면 다시 읽는다).
 * [계속] 을 누르면 다시 보이지 않는다 (MainActivity.SETUP_DONE).
 */
public class PermissionSetupActivity extends Activity {
    private static final int REQ_LOC = 11, REQ_BG = 12, REQ_NOTI = 13;
    private static final String[] LOC = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION };

    private Switch swLoc, swBg, swNoti;
    private TextView gpsState;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(Color.BLACK);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.BLACK);
        root.setPadding(dp(20), dp(28), dp(20), dp(24));

        TextView title = text("초기 단말 설정", 24, Color.WHITE, false);
        title.setGravity(Gravity.CENTER);
        root.addView(title, lp(dp(8)));
        root.addView(text("필수", 17, Color.GRAY, true), lp(dp(20)));

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.rgb(28, 28, 30));
        bg.setCornerRadius(dp(20));
        card.setBackground(bg);
        card.setPadding(dp(16), dp(6), dp(16), dp(6));
        swLoc = row(card, "위치 사용", "앱이 내 위치를 사용합니다", true, v -> toggleLocation());
        swBg = row(card, "백그라운드 위치 사용", "화면이 꺼지거나 다른 앱을 쓰는 동안에도 내 위치를 계속 보고합니다. "
                + "설정 화면에서 '항상 허용'을 고르세요.", true, v -> toggleBackground());
        swNoti = row(card, "알림 사용", "긴급(SOS)·경계구역 경보와 위치 공유 중 알림을 표시합니다", false, v -> toggleNotifications());
        root.addView(card, lp(dp(10)));

        gpsState = text("", 15, Color.GRAY, false);
        gpsState.setGravity(Gravity.END);
        gpsState.setPadding(0, dp(10), dp(8), 0);
        gpsState.setOnClickListener(v -> startActivity(new Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS)));
        root.addView(gpsState, lp(0));

        View spacer = new View(this);
        root.addView(spacer, new LinearLayout.LayoutParams(1, 0, 1f));

        Button next = new Button(this);
        next.setText("계속");
        next.setAllCaps(false);
        next.setTextSize(20);
        next.setTextColor(Color.WHITE);
        GradientDrawable nb = new GradientDrawable();
        nb.setColor(Color.rgb(10, 132, 255));
        nb.setCornerRadius(dp(28));
        next.setBackground(nb);
        next.setOnClickListener(v -> finishSetup());
        LinearLayout.LayoutParams np = new LinearLayout.LayoutParams(dp(180), dp(56));
        np.gravity = Gravity.CENTER_HORIZONTAL;
        np.topMargin = dp(24);
        root.addView(next, np);

        ScrollView sv = new ScrollView(this);
        sv.setFillViewport(true);
        sv.setBackgroundColor(Color.BLACK);
        sv.addView(root);
        setContentView(sv);
    }

    @Override
    protected void onResume() {
        super.onResume();
        refresh(); // 설정 화면에서 바꾸고 돌아온 경우
    }

    @Override
    public void onBackPressed() {
        finishSetup();
    }

    private void finishSetup() {
        getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE).edit().putBoolean(MainActivity.SETUP_DONE, true).apply();
        finish();
    }

    // ── 권한 상태 ──

    private boolean has(String p) {
        return checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean locationOn() {
        return has(Manifest.permission.ACCESS_FINE_LOCATION) || has(Manifest.permission.ACCESS_COARSE_LOCATION);
    }

    /** Android 9 이하는 백그라운드 위치 권한이 따로 없다 (위치 권한에 포함) */
    private boolean backgroundOn() {
        return Build.VERSION.SDK_INT < 29 ? locationOn() : locationOn() && has(Manifest.permission.ACCESS_BACKGROUND_LOCATION);
    }

    private boolean notificationsOn() {
        if (Build.VERSION.SDK_INT >= 33 && !has(Manifest.permission.POST_NOTIFICATIONS)) return false;
        return ((android.app.NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE)).areNotificationsEnabled();
    }

    private boolean gpsEnabled() {
        LocationManager lm = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) return false;
        if (Build.VERSION.SDK_INT >= 28) return lm.isLocationEnabled();
        return lm.isProviderEnabled(LocationManager.GPS_PROVIDER) || lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
    }

    private void refresh() {
        swLoc.setChecked(locationOn());
        swBg.setChecked(backgroundOn());
        swNoti.setChecked(notificationsOn());
        gpsState.setText(gpsEnabled() ? "✅ 위치 서비스(GPS) 켜짐" : "⚠️ 위치 서비스(GPS) 꺼짐 · 눌러서 켜기");
    }

    // ── 스위치 동작 ──

    private void toggleLocation() {
        if (locationOn()) { openAppSettings("위치 권한은 설정에서 끌 수 있습니다"); return; }
        requestOrSettings(LOC, REQ_LOC);
    }

    private void toggleBackground() {
        if (backgroundOn()) { openAppSettings("백그라운드 위치는 설정 > 권한 > 위치에서 바꿀 수 있습니다"); return; }
        if (!locationOn()) { toast("먼저 위치 사용을 켜세요"); refresh(); return; }
        // Android 11+ 는 요청하면 곧바로 위치 권한 설정 화면이 열린다 ('항상 허용' 선택)
        requestOrSettings(new String[]{ Manifest.permission.ACCESS_BACKGROUND_LOCATION }, REQ_BG);
    }

    private void toggleNotifications() {
        if (notificationsOn()) { openNotificationSettings(); return; }
        if (Build.VERSION.SDK_INT >= 33 && !has(Manifest.permission.POST_NOTIFICATIONS)) {
            requestOrSettings(new String[]{ Manifest.permission.POST_NOTIFICATIONS }, REQ_NOTI);
        } else {
            openNotificationSettings(); // 권한은 있는데 사용자가 알림을 꺼 둔 경우
        }
    }

    private void requestOrSettings(String[] perms, int code) {
        refresh(); // 스위치는 결과가 나올 때까지 실제 상태를 유지한다
        requestPermissions(perms, code);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        refresh();
        boolean granted = false;
        for (int g : grantResults) granted |= g == PackageManager.PERMISSION_GRANTED;
        // 거부됐고 시스템이 더 묻지 않는 상태('다시 묻지 않음')면 직접 설정에서 켜야 한다
        if (!granted && permissions.length > 0 && !shouldShowRequestPermissionRationale(permissions[0])) {
            if (requestCode == REQ_NOTI) openNotificationSettings();
            else openAppSettings("설정 > 권한에서 허용해 주세요");
        }
    }

    private void openAppSettings(String msg) {
        toast(msg);
        startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getPackageName(), null)));
    }

    private void openNotificationSettings() {
        if (Build.VERSION.SDK_INT >= 26) {
            startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()));
        } else {
            openAppSettings("알림은 설정에서 바꿀 수 있습니다");
        }
    }

    // ── 화면 구성 ──

    private Switch row(LinearLayout card, String title, String desc, boolean divider, View.OnClickListener onClick) {
        LinearLayout r = new LinearLayout(this);
        r.setOrientation(LinearLayout.HORIZONTAL);
        r.setGravity(Gravity.CENTER_VERTICAL);
        r.setPadding(0, dp(14), 0, dp(14));
        LinearLayout texts = new LinearLayout(this);
        texts.setOrientation(LinearLayout.VERTICAL);
        texts.addView(text(title, 18, Color.WHITE, true));
        texts.addView(text(desc, 14, Color.rgb(210, 210, 215), false));
        r.addView(texts, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        Switch sw = new Switch(this);
        sw.setPadding(dp(12), 0, 0, 0);
        // 눌렀을 때만 동작 (refresh 의 setChecked 로는 동작하지 않게 click 으로 받는다)
        sw.setOnClickListener(onClick);
        r.addView(sw);
        card.addView(r);
        if (divider) {
            View line = new View(this);
            line.setBackgroundColor(Color.rgb(58, 58, 60));
            card.addView(line, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 1));
        }
        return sw;
    }

    private TextView text(String s, int sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }

    private LinearLayout.LayoutParams lp(int bottom) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        p.bottomMargin = bottom;
        return p;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private void toast(String s) {
        Toast.makeText(this, s, Toast.LENGTH_LONG).show();
    }
}
