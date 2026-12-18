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
    // The upload key, for the AAB uploaded to Google Play. Its certificate is
    // the one registered for org.lightningrodlabs.presence (SHA-256
    // 7C:82:F3:...:F0:AA, apps/standalone/MOBILE.md, "Google Play").
    // gen/android/keystore.properties (gitignored) names storeFile and
    // keyAlias. The passwords come from the environment variables
    // ANDROID_RELEASE_KEYSTORE_PASSWORD and ANDROID_RELEASE_KEY_PASSWORD (the
    // key password defaults to the store password), or else from
    // storePassword and keyPassword in the file. Without the file the release
    // build is unsigned.
    val keystoreProperties = Properties().apply {
        val propFile = rootProject.file("keystore.properties")
        if (propFile.exists()) {
            propFile.inputStream().use { load(it) }
        }
    }
    signingConfigs {
        if (keystoreProperties.containsKey("storeFile")) {
            create("release") {
                val storePass = System.getenv("ANDROID_RELEASE_KEYSTORE_PASSWORD")?.takeIf { it.isNotEmpty() }
                    ?: keystoreProperties.getProperty("storePassword")
                storeFile = file(keystoreProperties.getProperty("storeFile"))
                storePassword = storePass
                keyAlias = keystoreProperties.getProperty("keyAlias")
                keyPassword = System.getenv("ANDROID_RELEASE_KEY_PASSWORD")?.takeIf { it.isNotEmpty() }
                    ?: keystoreProperties.getProperty("keyPassword")
                    ?: storePass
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

// A signed release build must carry an explicit versionCode below
// MAX_PLAY_VERSION_CODE. Without --config, Tauri derives the code from the
// version (17006 for 0.17.6). Play refuses any later upload with a lower
// code, and the CI build numbers (run number + 100) would not pass 17006 for
// thousands of runs, so one upload of such a build would lock CI out.
val MAX_PLAY_VERSION_CODE = 10000
gradle.taskGraph.whenReady {
    val signedRelease = android.signingConfigs.findByName("release") != null &&
        allTasks.any { it.project == project && it.name.contains("Release") }
    val code = android.defaultConfig.versionCode ?: 0
    if (signedRelease && code >= MAX_PLAY_VERSION_CODE) {
        throw GradleException(
            "A signed release build needs a versionCode below $MAX_PLAY_VERSION_CODE, not $code " +
            "(without --config, Tauri derives the code from the version). Pass one, for example " +
            "--config '{\"bundle\":{\"android\":{\"versionCode\":N}}}' with N above the " +
            "last code uploaded to Play (apps/standalone/MOBILE.md, \"The AAB\")."
        )
    }
}
