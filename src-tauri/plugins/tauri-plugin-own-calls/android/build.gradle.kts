plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

// DIRAC_OWN_SDP=1 leaves javax.sip:android-jain-sip-ri out, which must not be
// in a release, and builds src/ownSdp in its place.
val ownSdp = System.getenv("DIRAC_OWN_SDP") == "1"

android {
    namespace = "chat.dirac.owncalls"
    compileSdk = 34

    defaultConfig {
        // The app's own floor (gen/android/app/build.gradle.kts).
        minSdk = 29
        consumerProguardFiles("consumer-rules.pro")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
    if (ownSdp) sourceSets.getByName("main").java.directories.add("src/ownSdp/java")
}

dependencies {
    implementation("io.livekit:livekit-android:2.32.0") {
        if (ownSdp) exclude(group = "javax.sip")
    }
    // Runs the model that finds the person whose background is blurred. 2.x is
    // larger, and 2.5 needs a newer Kotlin than Tauri's project has.
    implementation("com.google.ai.edge.litert:litert:1.4.2")
    // LiveKit's public types show these.
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.google.protobuf:protobuf-javalite:3.25.9")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.6.0")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation(project(":tauri-android"))
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
}
