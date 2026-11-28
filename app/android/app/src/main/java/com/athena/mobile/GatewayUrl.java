package com.athena.mobile;

import java.net.URI;
import java.util.Locale;

/** 사용자가 입력한 게이트웨이 주소를 https://호스트:포트 로 정리한다. */
final class GatewayUrl {
    static final int DEFAULT_PORT = 5101;

    private GatewayUrl() {}

    /** 정리된 주소, 받을 수 없으면 null. http 는 받지 않는다 (휴대폰 위치 권한이 HTTPS 에서만 동작). */
    static String normalize(String input) {
        if (input == null) return null;
        String s = input.trim();
        if (s.isEmpty()) return null;
        if (!s.contains("://")) s = "https://" + s;
        try {
            URI u = new URI(s);
            if (!"https".equalsIgnoreCase(u.getScheme())) return null;
            String host = u.getHost();
            if (host == null || host.isEmpty()) return null;
            int port = u.getPort() == -1 ? DEFAULT_PORT : u.getPort();
            if (port < 1 || port > 65535) return null;
            return "https://" + host.toLowerCase(Locale.ROOT) + ":" + port;
        } catch (Exception e) {
            return null;
        }
    }
}
