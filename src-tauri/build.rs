fn main() {
    if std::env::var("PROFILE").as_deref() == Ok("release")
        && std::env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_none()
    {
        panic!("Release builds must embed the frontend. Run npm run build:desktop from the project root.");
    }
    tauri_build::build();
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=../setup/catalog.json");
    println!("cargo:rerun-if-changed=../dist");
}
