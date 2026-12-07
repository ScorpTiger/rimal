package com.rimal.offroad.car;

import androidx.annotation.NonNull;
import androidx.car.app.CarAppService;
import androidx.car.app.Session;
import androidx.car.app.validation.HostValidator;

/** Android Auto entry point. */
public class RimalCarAppService extends CarAppService {
    @NonNull @Override
    public HostValidator createHostValidator() {
        // Rimal is installed outside the Play Store, so any Android Auto host may connect.
        return HostValidator.ALLOW_ALL_HOSTS_VALIDATOR;
    }
    @NonNull @Override
    public Session onCreateSession() { return new RimalSession(); }
}
