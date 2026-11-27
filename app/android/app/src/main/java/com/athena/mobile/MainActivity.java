package com.athena.mobile;

import android.Manifest;
import android.content.pm.PackageManager;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.webkit.SslErrorHandler;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

import java.io.InputStream;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.util.Arrays;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // 게이트웨이는 자체 서명 인증서를 쓴다. WebView 는 network_security_config 의
        // 신뢰 인증서를 따르지 않으므로, APK 에 넣은 게이트웨이 인증서와 똑같을 때만 통과시킨다.
        final byte[] trusted = loadGatewayCert();
        bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                if (trusted != null) {
                    try {
                        if (Arrays.equals(encoded(error.getCertificate()), trusted)) {
                            handler.proceed();
                            return;
                        }
                    } catch (Exception ignored) {
                        // 아래에서 거부
                    }
                }
                handler.cancel();
            }
        });

        // Android 13+ : 백그라운드 추적 중 알림을 보이려면 알림 권한이 필요하다
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
        }
    }

    /** 인증서 DER. getX509Certificate() 는 Android 10+ 전용이라, 그 아래는 saveState 의 같은 바이트를 쓴다. */
    private static byte[] encoded(SslCertificate sc) throws Exception {
        if (sc == null) return null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            Certificate c = sc.getX509Certificate();
            return c == null ? null : c.getEncoded();
        }
        return SslCertificate.saveState(sc).getByteArray("x509-certificate");
    }

    private byte[] loadGatewayCert() {
        int id = getResources().getIdentifier("gateway_cert", "raw", getPackageName());
        if (id == 0) return null;
        try (InputStream in = getResources().openRawResource(id)) {
            return CertificateFactory.getInstance("X.509").generateCertificate(in).getEncoded();
        } catch (Exception e) {
            return null;
        }
    }
}
