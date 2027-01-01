fn main() {
    println!("cargo:rerun-if-changed=../package.json");
    let text = std::fs::read_to_string("../package.json").expect("package.json");
    let package: serde_json::Value = serde_json::from_str(&text).expect("parse package.json");
    let version = package["version"].as_str().expect("package.json version");
    println!("cargo:rustc-env=STAR_SSH_VERSION={version}");
}
