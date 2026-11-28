package com.athena.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** 설정 화면에서 게이트웨이 주소를 보고 바꾸는 플러그인 (app/src/native.ts 의 gatewayAddress / changeGatewayAddress) */
@CapacitorPlugin(name = "GatewayAddress")
public class GatewayAddressPlugin extends Plugin {

    @PluginMethod
    public void get(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("url", ((MainActivity) getActivity()).savedUrl());
        call.resolve(ret);
    }

    /** 주소 입력 창을 띄운다. 저장되면 앱 화면이 새 주소로 다시 열린다. */
    @PluginMethod
    public void change(PluginCall call) {
        ((MainActivity) getActivity()).showAddressDialog(true);
        call.resolve();
    }
}
