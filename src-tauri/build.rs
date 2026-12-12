fn main() {
    tauri_build::build();
    println!("cargo:rerun-if-changed=../setup/catalog.json");
    println!("cargo:rerun-if-changed=../dist");
}
