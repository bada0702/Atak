package com.athena.mobile;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.InputStream;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Date;

import org.junit.Test;

/** 게이트웨이 CA 서명 확인 시험 (시험 인증서는 gateway/tools/issue_cert.sh 로 만들었다) */
public class CaCheckTest {

    private static X509Certificate load(String name) throws Exception {
        try (InputStream in = CaCheckTest.class.getClassLoader().getResourceAsStream(name)) {
            return (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(in);
        }
    }

    /** 시험 인증서가 오래돼도 깨지지 않게, 발급 하루 뒤를 '지금'으로 쓴다 */
    private static Date validTime(X509Certificate c) {
        return new Date(c.getNotBefore().getTime() + 86_400_000L);
    }

    @Test
    public void CA가_서명한_인증서는_통과() throws Exception {
        X509Certificate leaf = load("leaf.pem");
        assertTrue(CaCheck.signedBy(leaf, load("ca.pem"), validTime(leaf)));
    }

    @Test
    public void 다른_키로_서명한_인증서는_거부() throws Exception {
        X509Certificate other = load("other.pem");
        assertFalse(CaCheck.signedBy(other, load("ca.pem"), validTime(other)));
    }

    @Test
    public void 만료된_인증서는_거부() throws Exception {
        assertFalse(CaCheck.signedBy(load("leaf.pem"), load("ca.pem"), new Date(4102444800000L))); // 2100-01-01
    }

    @Test
    public void 인증서가_없으면_거부() throws Exception {
        assertFalse(CaCheck.signedBy(null, load("ca.pem"), new Date()));
    }

    @Test
    public void SAN에_있는_호스트는_통과() throws Exception {
        X509Certificate leaf = load("leaf.pem");
        Date now = validTime(leaf);
        assertTrue(CaCheck.signedBy(leaf, load("ca.pem"), now, "localhost"));
        assertTrue(CaCheck.signedBy(leaf, load("ca.pem"), now, "LOCALHOST"));
        assertTrue(CaCheck.signedBy(leaf, load("ca.pem"), now, "127.0.0.1"));
        assertTrue(CaCheck.signedBy(leaf, load("ca.pem"), now, "192.0.2.10"));
    }

    @Test
    public void SAN에_없는_호스트는_거부() throws Exception {
        X509Certificate leaf = load("leaf.pem");
        Date now = validTime(leaf);
        assertFalse(CaCheck.signedBy(leaf, load("ca.pem"), now, "evil.example"));
        assertFalse(CaCheck.signedBy(leaf, load("ca.pem"), now, "192.0.2.11"));
        assertFalse(CaCheck.signedBy(leaf, load("ca.pem"), now, "sub.localhost"));
    }
}
