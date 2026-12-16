buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        // AGP 8.7.3 and Gradle 8.9, not the 9.x that `tauri android init`
        // writes: AGP 9 needs Android build-tools 36, and the flake's Android
        // SDK (runtime-tauri's tauriAndroidDev shell) carries 34.0.0 in a
        // read-only store path, so Gradle cannot install another. 8.7 is the
        // last line whose default build-tools is 34.0.0, and the scanner
        // plugin's camera library needs 8.6 or later.
        classpath("com.android.tools.build:gradle:8.7.3")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.2.10")
    }
}

allprojects {
    repositories {
        google()
        mavenCentral()
    }
}

tasks.register("clean").configure {
    delete("build")
}

