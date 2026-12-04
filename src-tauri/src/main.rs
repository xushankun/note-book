// release 版不弹控制台。debug 版保留控制台以便看回溯。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    notes_book_lib::run()
}
