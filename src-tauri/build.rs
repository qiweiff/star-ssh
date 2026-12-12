fn main() {
    // A fresh checkout can run Rust checks without Go or a multi-architecture
    // Docker builder. Release builds always embed all four binaries.
    println!("cargo:rerun-if-changed=resources");
    for (flag, name) in [("has_helper", "star-ssh-helper"), ("has_nginx", "nginx")] {
        println!("cargo:rustc-check-cfg=cfg({flag})");
        if ["amd64", "arm64"].iter().all(|arch| {
            std::path::Path::new(&format!("resources/{name}-linux-{arch}")).is_file()
        }) {
            println!("cargo:rustc-cfg={flag}");
        }
    }
    tauri_build::build()
}
