package com.athena.mobile;

import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.widget.EditText;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.CapConfig;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Date;

public class MainActivity extends BridgeActivity {
    static final String PREFS = "athena_gateway";
    private static final String KEY_URL = "url";
    /** 첫 실행 권한 설정 화면(PermissionSetupActivity)을 마쳤는가 */
    static final String SETUP_DONE = "permission_setup_done";

    private X509Certificate ca;
    private AlertDialog dialog; // 주소·오류 창은 한 번에 하나만

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(GatewayAddressPlugin.class);

        // 게이트웨이 주소는 APK 에 고정하지 않고 저장된 값으로 설정을 만든다 (IP 가 바뀌어도 재설치 없이).
        // capacitor.config.ts 의 android 설정과 같은 값을 유지한다.
        final String url = savedUrl();
        if (url != null) {
            config = new CapConfig.Builder(this).setServerUrl(url).setUseLegacyBridge(true).create();
        }
        super.onCreate(savedInstanceState);

        // 팀원 SOS 를 받으면 화면을 누르지 않아도 경보음이 울려야 한다 (WebView 기본값은 터치 없이는 재생 차단)
        bridge.getWebView().getSettings().setMediaPlaybackRequiresUserGesture(false);

        // 게이트웨이는 전용 CA 가 발급한 인증서를 쓴다. WebView 는 network_security_config 를 따르지 않으므로 여기서 확인한다.
        // ① 우리 CA 서명·유효기간·serverAuth ② 접속 호스트가 저장된 게이트웨이 호스트와 같고
        // ③ 그 호스트가 인증서 SAN(IP·DNS)에 있음을 모두 확인한다.
        // 호스트 검증을 끄려면 빌드 때 GATEWAY_ALLOW_ANY_HOST=1 을 준 경우에만 허용한다(명시적 설정).
        ca = loadCa();
        bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                X509Certificate leaf = x509(error.getCertificate());
                String target = error.getUrl();
                String host = target != null ? Uri.parse(target).getHost() : null;
                String expected = url != null ? Uri.parse(url).getHost() : null;
                boolean sameGateway = host != null && expected != null && host.equalsIgnoreCase(expected);
                boolean certOk = allowAnyHost()
                        ? CaCheck.signedBy(leaf, ca, new Date())
                        : CaCheck.signedBy(leaf, ca, new Date(), host);
                if (sameGateway && certOk) {
                    handler.proceed();
                    return;
                }
                handler.cancel();
                if (url != null && target != null && target.startsWith(url)) {
                    showConnectError(url, "게이트웨이 인증서 또는 호스트 이름을 확인할 수 없습니다");
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (url != null && request.isForMainFrame()) showConnectError(url, "게이트웨이에 연결할 수 없습니다");
            }
        });

        if (url == null) showAddressDialog(false);

        // 첫 실행: 위치·백그라운드 위치·알림 권한 설정 화면을 먼저 띄운다 (알림 권한 요청도 여기서 한다)
        if (savedInstanceState == null && !getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean(SETUP_DONE, false)) {
            startActivity(new Intent(this, PermissionSetupActivity.class));
        }
    }

    /** 저장된 게이트웨이 주소, 없으면 null */
    String savedUrl() {
        return GatewayUrl.normalize(getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_URL, null));
    }

    /** 주소를 저장하고 새 주소로 앱 화면을 다시 연다 */
    void restartWith(String url) {
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, url).apply();
        recreate();
    }

    /** 게이트웨이 주소 입력 창. cancelable 이면 [취소] 가 있다 (설정 화면에서 열 때). */
    void showAddressDialog(boolean cancelable) {
        runOnUiThread(() -> openAddressDialog(cancelable, null));
    }

    private void openAddressDialog(boolean cancelable, String message) {
        if (isFinishing() || (dialog != null && dialog.isShowing())) return;
        final EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setSingleLine(true);
        String current = savedUrl();
        input.setText(current != null ? current : getString(R.string.default_gateway_url));
        input.setHint("192.168.0.2 또는 https://192.168.0.2:5101");
        AlertDialog.Builder b = new AlertDialog.Builder(this)
                .setTitle("게이트웨이 주소")
                .setMessage(message != null ? message : "게이트웨이 PC 의 주소를 입력하세요. 포트를 생략하면 5101 입니다.")
                .setView(input)
                .setCancelable(false)
                .setPositiveButton("연결", null);
        if (cancelable) b.setNegativeButton("취소", null);
        dialog = b.create();
        dialog.setOnShowListener(d -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String url = GatewayUrl.normalize(input.getText().toString());
            if (url == null) {
                input.setError("주소 형식이 올바르지 않습니다 (https 만 가능)");
                return;
            }
            dialog.dismiss();
            restartWith(url);
        }));
        dialog.show();
    }

    /** 접속 실패 안내: [다시 시도] 또는 [주소 변경] — 잘못된 주소로 빈 화면에 갇히지 않게 */
    private void showConnectError(String url, String reason) {
        runOnUiThread(() -> {
            if (isFinishing() || (dialog != null && dialog.isShowing())) return;
            dialog = new AlertDialog.Builder(this)
                    .setTitle(reason)
                    .setMessage(url + "\n\n게이트웨이가 켜져 있는지, 같은 망에 연결되어 있는지 확인하세요.")
                    .setCancelable(false)
                    .setPositiveButton("다시 시도", (d, w) -> bridge.getWebView().loadUrl(url))
                    .setNegativeButton("주소 변경", (d, w) -> openAddressDialog(false, null))
                    .create();
            dialog.show();
        });
    }

    /** WebView 가 준 인증서를 X509 로. getX509Certificate() 는 Android 10+ 전용이라, 그 아래는 saveState 의 같은 바이트를 쓴다. */
    private static X509Certificate x509(SslCertificate sc) {
        if (sc == null) return null;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                return (X509Certificate) sc.getX509Certificate();
            }
            byte[] der = SslCertificate.saveState(sc).getByteArray("x509-certificate");
            if (der == null) return null;
            return (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(new ByteArrayInputStream(der));
        } catch (Exception e) {
            return null;
        }
    }

    /** build_apk.sh 가 넣은 gateway_allow_any_host=1 이면 호스트 이름 검증을 끈다(기본은 켜짐). */
    private boolean allowAnyHost() {
        int id = getResources().getIdentifier("gateway_allow_any_host", "string", getPackageName());
        if (id == 0) return false;
        try {
            return "1".equals(getString(id).trim());
        } catch (Exception e) {
            return false;
        }
    }

    /** APK 에 넣은 게이트웨이 CA (build_apk.sh 가 res/raw/gateway_ca.pem 으로 넣는다). 없으면 null → 모두 거부 */
    private X509Certificate loadCa() {
        int id = getResources().getIdentifier("gateway_ca", "raw", getPackageName());
        if (id == 0) return null;
        try (InputStream in = getResources().openRawResource(id)) {
            return (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(in);
        } catch (Exception e) {
            return null;
        }
    }
}
