package com.rimal.offroad.car;

import android.content.Intent;
import androidx.annotation.NonNull;
import androidx.car.app.Screen;
import androidx.car.app.Session;
import androidx.lifecycle.DefaultLifecycleObserver;
import androidx.lifecycle.LifecycleOwner;

public class RimalSession extends Session {
    private CarMapRenderer renderer;
    @NonNull @Override
    public Screen onCreateScreen(@NonNull Intent intent) {
        renderer = new CarMapRenderer(getCarContext());
        CarState.carConnected = true;
        getLifecycle().addObserver(new DefaultLifecycleObserver() {
            @Override public void onDestroy(@NonNull LifecycleOwner owner) { CarState.carConnected = false; renderer.release(); }
        });
        return new MapScreen(getCarContext(), renderer);
    }
}
