plugins { id("com.android.application") }

android {
    namespace = "io.github.mimamori.caller"
    compileSdk = 36
    defaultConfig {
        applicationId = "io.github.mimamori.caller"
        minSdk = 26
        targetSdk = 36
        versionCode = 5
        versionName = "1.1.3"
        manifestPlaceholders["cleartext"] = false
    }
    buildTypes {
        debug { manifestPlaceholders["cleartext"] = true } // パソコンの中のコアで試すとき
        release {
            // ストアには出さず、作った Mac やパソコンから USB で入れるため、その機械の開発用の鍵で署名する
            signingConfig = signingConfigs.getByName("debug")
            isMinifyEnabled = false
        }
    }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    lint { warningsAsErrors = true; abortOnError = true; disable += setOf("OldTargetApi", "GradleDependency", "AndroidGradlePluginVersion", "NewerVersionAvailable") }
    // コアの試験と同じ番号の一覧を使い、両方の判定がずれないようにする
    sourceSets.getByName("test").resources.directories.add("../../core/test/fixtures")
}

dependencies {
    implementation("com.journeyapps:zxing-android-embedded:4.3.0") // 設定の QR コードを読み取る。通信はしない
    implementation("androidx.core:core:1.13.1") // 上の部品が使う。自動では入らず、ないと読み取り画面を開いたときに落ちる
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}
