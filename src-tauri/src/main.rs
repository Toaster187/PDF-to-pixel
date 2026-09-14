#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--render-worker") {
        std::process::exit(pdf_pixel_lib::render_worker());
    }
    pdf_pixel_lib::run();
}
