plugins {
    id("com.android.application")
}

android {
    namespace = "com.g2codeterminal.relay"
    // GeckoView 159 requires compiling against 37.2; targetSdk stays at 36.
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = "com.g2codeterminal.relay"
        manifestPlaceholders["relayLabel"] = "G2 Relay"
        minSdk = 26
        targetSdk = 36
        versionCode = 26
        versionName = "0.6.5"
        // The test phone (Galaxy Z Fold5) is arm64; GeckoView ships every ABI.
        ndk { abiFilters += "arm64-v8a" }
    }

    // Keep the signed-in companion installed even when CI's debug key rotates.
    buildTypes {
        create("btCheck") {
            initWith(getByName("debug"))
            applicationIdSuffix = ".btcheck"
            manifestPlaceholders["relayLabel"] = "G2 Relay BT Test"
        }
        // CI debug certificates can differ between runs. Keep the known-good
        // Live install and its signed-in browser available during field tests.
        create("btTrial") {
            initWith(getByName("debug"))
            applicationIdSuffix = ".bttrial"
            manifestPlaceholders["relayLabel"] = "G2 Relay Trial"
        }
        create("btLive") {
            initWith(getByName("debug"))
            applicationIdSuffix = ".btlive"
            manifestPlaceholders["relayLabel"] = "G2 Relay Live"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

androidComponents {
    onVariants(selector().withBuildType("btCheck")) { variant ->
        variant.outputs.forEach {
            it.versionCode.set(22)
            it.versionName.set("0.6.0.1")
        }
    }
}

dependencies {
    implementation("org.mozilla.geckoview:geckoview:159.0.20261102144711")
    implementation("org.java-websocket:Java-WebSocket:1.6.0")
    testImplementation("junit:junit:4.13.2")
}
