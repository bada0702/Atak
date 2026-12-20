package com.athena.mobile;

import java.net.InetAddress;
import java.security.cert.X509Certificate;
import java.util.Collection;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * 게이트웨이 서버 인증서가 APK 에 넣은 게이트웨이 CA 로 서명되었고 유효기간 안이며,
 * 서버용 인증서(serverAuth)이고 접속 호스트 이름이 인증서 SAN 과 맞는지 확인한다.
 */
final class CaCheck {
    private static final String OID_SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
    private static final int SAN_DNS = 2;
    private static final int SAN_IP = 7;

    private CaCheck() {}

    /** 호스트 이름 확인 없이 CA 서명·유효기간만 (예전 호출 호환용). */
    static boolean signedBy(X509Certificate leaf, X509Certificate ca, Date now) {
        return signedBy(leaf, ca, now, null);
    }

    /**
     * host 가 null/빈 값이면 호스트 이름은 보지 않는다. 값이 있으면 인증서 SAN 의 dNSName/IPAddress 와 대조한다.
     * (주소(호스트) 일치를 보지 않으면, 이 CA 가 서명한 다른 주소의 위조 게이트웨이를 구별할 수 없다)
     */
    static boolean signedBy(X509Certificate leaf, X509Certificate ca, Date now, String host) {
        if (leaf == null || ca == null) return false;
        try {
            leaf.verify(ca.getPublicKey());
            leaf.checkValidity(now);
            if (!allowsServerAuth(leaf)) return false;
            return host == null || host.trim().isEmpty() || hostMatches(leaf, host);
        } catch (Exception e) {
            return false;
        }
    }

    /** ExtendedKeyUsage 가 있으면 serverAuth("1.3.6.1.5.5.7.3.1") 를 포함해야 한다 (클라이언트용 인증서 거부). */
    private static boolean allowsServerAuth(X509Certificate leaf) throws Exception {
        List<String> eku = leaf.getExtendedKeyUsage();
        return eku == null || eku.contains(OID_SERVER_AUTH);
    }

    private static boolean hostMatches(X509Certificate leaf, String host) throws Exception {
        String h = host.trim().toLowerCase(Locale.ROOT);
        if (h.startsWith("[") && h.endsWith("]")) h = h.substring(1, h.length() - 1);
        while (h.endsWith(".")) h = h.substring(0, h.length() - 1);
        boolean ipLiteral = h.indexOf(':') >= 0 || h.matches("\\d{1,3}(\\.\\d{1,3}){3}");
        String ipCanon = null;
        if (ipLiteral) {
            try {
                ipCanon = InetAddress.getByName(h).getHostAddress();
            } catch (Exception ignored) {
                ipCanon = h;
            }
        }
        Collection<List<?>> sans = leaf.getSubjectAlternativeNames();
        if (sans == null) return false;
        for (List<?> san : sans) {
            if (san == null || san.size() < 2 || !(san.get(0) instanceof Integer)) continue;
            int type = (Integer) san.get(0);
            String value = String.valueOf(san.get(1));
            if (type == SAN_IP && ipLiteral) {
                String v = value;
                try {
                    v = InetAddress.getByName(value).getHostAddress();
                } catch (Exception ignored) {
                    // 그대로 문자열로 비교한다
                }
                if (v.equalsIgnoreCase(ipCanon) || value.equalsIgnoreCase(h)) return true;
            } else if (type == SAN_DNS && !ipLiteral) {
                String d = value.toLowerCase(Locale.ROOT);
                if (d.equals(h)) return true;
                if (d.startsWith("*.")) {
                    // 와일드카드는 한 단계 라벨만 대체한다 (*.example.com 은 a.example.com 만)
                    String suffix = d.substring(1);
                    int dot = h.indexOf('.');
                    if (dot > 0 && h.substring(dot).equals(suffix)) return true;
                }
            }
        }
        return false;
    }
}
