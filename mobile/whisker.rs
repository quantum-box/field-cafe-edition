use whisker_cng::AppIcon;
use whisker_cng::plugins::info_plist_extra::InfoPlistExtra;

fn main() {
    // CI sets BUILD_NUMBER (the workflow run number) so every TestFlight
    // upload gets a new build number. Local builds use 1.
    let build_number = std::env::var("BUILD_NUMBER")
        .ok()
        .and_then(|n| n.parse::<u32>().ok())
        .unwrap_or(1);
    // The version also changes on every upload (0.2.<build number>), so the
    // version alone tells which build is installed. Local builds stay 0.2.0.
    // Keep "0.2" in sync with `app_version()` in src/lib.rs.
    let version = match std::env::var("BUILD_NUMBER") {
        Ok(_) => format!("0.2.{build_number}"),
        Err(_) => "0.2.0".to_owned(),
    };
    whisker_cng::run(move |app| {
        app.name("Field Cafe Staff")
            .bundle_id("com.quantumbox.fieldcafe.staff")
            .background("#FFFFFF")
            .version(&version)
            .build_number(build_number);

        // App Store needs an icon; actool derives every size from this 1024×1024 PNG.
        app.plugin::<AppIcon>(|c| {
            c.source("assets/icon.png");
        });

        // Export compliance: the app only uses standard encryption (HTTPS) and
        // needs no export documents, so TestFlight stops asking on every build.
        app.plugin::<InfoPlistExtra>(|c| {
            c.add("ITSAppUsesNonExemptEncryption", "NO");
            // Agent にカメラで撮った写真を渡すとき。
            c.add(
                "NSCameraUsageDescription",
                "撮った写真を Field Agent に渡すためにカメラを使います。",
            );
        });

        app.android(|a| {
            a.package("app.txcloud.fieldcafe.staff")
                .application_id("app.txcloud.fieldcafe.staff")
                .launcher_activity(".MainActivity")
                .min_sdk(24)
                .target_sdk(34);
        });

        app.ios(|i| {
            i.bundle_id("com.quantumbox.fieldcafe.staff")
                .scheme("Field Cafe Staff")
                .deployment_target("15.0");
        });
    });
}
