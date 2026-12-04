fn main() {
    // 显式声明对前端产物的依赖，防止 build script 指纹沿用旧结果，
    // 导致发布产物嵌入上一轮的旧前端资源（不白屏，但界面是旧的）。
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string());
    println!("cargo:rerun-if-changed={}/../dist", manifest_dir);
    println!("cargo:rerun-if-changed={}/../dist/assets", manifest_dir);

    tauri_build::build()
}
