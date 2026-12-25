package com.dimzfrantic.tele2drive.mobile;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(MediaBackupPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
