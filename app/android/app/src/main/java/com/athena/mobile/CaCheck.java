package com.athena.mobile;

import java.security.cert.X509Certificate;
import java.util.Date;

/** 게이트웨이 서버 인증서가 APK 에 넣은 게이트웨이 CA 로 서명되었고 유효기간 안인지 확인한다. */
final class CaCheck {
    private CaCheck() {}

    static boolean signedBy(X509Certificate leaf, X509Certificate ca, Date now) {
        if (leaf == null || ca == null) return false;
        try {
            leaf.verify(ca.getPublicKey());
            leaf.checkValidity(now);
            return true;
        } catch (Exception e) {
            return false;
        }
    }
}
