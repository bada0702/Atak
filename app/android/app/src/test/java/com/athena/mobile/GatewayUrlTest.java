package com.athena.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

/** 게이트웨이 주소 입력 정리 시험 */
public class GatewayUrlTest {

    @Test
    public void 스킴과_기본포트를_붙인다() {
        assertEquals("https://192.168.0.9:5101", GatewayUrl.normalize(" 192.168.0.9 "));
    }

    @Test
    public void 대문자_스킴_경로_끝슬래시를_정리한다() {
        assertEquals("https://gw.local:8443", GatewayUrl.normalize("HTTPS://Gw.Local:8443/abc/"));
    }

    @Test
    public void 포트는_그대로_둔다() {
        assertEquals("https://192.168.0.9:7000", GatewayUrl.normalize("192.168.0.9:7000"));
    }

    @Test
    public void IPv6_주소를_받는다() {
        assertEquals("https://[fe80::1]:5101", GatewayUrl.normalize("[fe80::1]"));
    }

    @Test
    public void 잘못된_주소는_null() {
        String[] bad = {null, "", "   ", "https://", "http://1.2.3.4", "1.2.3.4:99999", "1.2.3.4:0", "a b", "ftp://1.2.3.4"};
        for (String s : bad) assertNull(s, GatewayUrl.normalize(s));
    }
}
