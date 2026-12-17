import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

android {
    // The newest platform the flake's Android SDK carries (runtime-tauri's
    // tauriAndroidDev shell); `tauri android init` writes a newer one.
    compileSdk = 36
    // Must match the flake's NDK: AGP needs it to find llvm-strip, and without
    // it the Rust library is packaged unstripped.
    ndkVersion = "28.2.13676358"
    namespace = "org.lightningrodlabs.presence"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "org.lightningrodlabs.presence"
        minSdk = 24
        targetSdk = 36
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    // The release key, for the AAB uploaded to Google Play. Its certificate is
    // the one registered for org.lightningrodlabs.presence (SHA-256
    // 7C:82:F3:...:F0:AA, apps/standalone/MOBILE.md, "Google Play"). CI writes
    // gen/android/keystore.properties (gitignored) from repository secrets;
    // without the file the release build is unsigned.
    val keystoreProperties = Properties().apply {
        val propFile = rootProject.file("keystore.properties")
        if (propFile.exists()) {
            propFile.inputStream().use { load(it) }
        }
    }
    signingConfigs {
        if (keystoreProperties.containsKey("storeFile")) {
            create("release") {
                storeFile = file(keystoreProperties.getProperty("storeFile"))
                storePassword = keystoreProperties.getProperty("storePassword")
                keyAlias = keystoreProperties.getProperty("keyAlias")
                keyPassword = keystoreProperties.getProperty("keyPassword")
            }
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            // Unlike the Tauri template, AGP strips the Rust library: with the
            // Holochain conductor inside, an unstripped debug library makes an
            // APK of several hundred MB.
        }
        getByName("release") {
            signingConfigs.findByName("release")?.let { signingConfig = it }
            // No R8. Build 108 (2026-12-17) crashed at start: R8 removed an
            // enum's values() that Tauri's PluginManager reads by reflection,
            // and the Rust side finds plugin classes by name. The Java part of
            // the app is small, so shrinking it saves little.
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
