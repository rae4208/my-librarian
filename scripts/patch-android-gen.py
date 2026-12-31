#!/usr/bin/env python3
"""Vá thư mục gen/android do Tauri sinh ra (không commit vào git):
- AndroidManifest: quyền REQUEST_INSTALL_PACKAGES (tự cập nhật APK).
- file_paths.xml: thêm files-path để FileProvider chia sẻ APK đã tải trong vùng dữ liệu app.
- MainActivity.kt: hàm installApk() mở trình cài đặt hệ thống qua FileProvider,
  chưa có quyền cài app thì mở màn hình cấp quyền và trả "permission".
- build.gradle.kts: ký debug + release bằng keystore chung crates/ipad/android/debug.keystore
  (đường dẫn tương đối, CI giải mã keystore từ secret vào đúng chỗ đó).
- Icon Muninn: `tauri android init` sinh mipmap logo Tauri mặc định và KHÔNG tự lấy
  crates/ipad/icons/icon.png, nên phải thay mọi ic_launcher/foreground/background ở đây.

Chạy sau `cargo tauri android init`, trước khi build. Chạy lại nhiều lần không sao.
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
APP = ROOT / "crates/ipad/gen/android/app"
if not APP.is_dir():
    sys.exit(f"Không thấy {APP} — chạy `cargo tauri android init` trước")

# 1. AndroidManifest.xml
mf = APP / "src/main/AndroidManifest.xml"
s = mf.read_text()
if "REQUEST_INSTALL_PACKAGES" not in s:
    s = s.replace(
        '<uses-permission android:name="android.permission.INTERNET" />',
        '<uses-permission android:name="android.permission.INTERNET" />\n'
        '    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />',
    )
    mf.write_text(s)
    print("manifest: +REQUEST_INSTALL_PACKAGES")

# 2. file_paths.xml
fp = APP / "src/main/res/xml/file_paths.xml"
s = fp.read_text()
if "files-path" not in s:
    s = s.replace("</paths>", '  <files-path name="app_files" path="." />\n</paths>')
    fp.write_text(s)
    print("file_paths: +files-path")

# 3. MainActivity.kt
main = next(APP.glob("src/main/java/**/MainActivity.kt"))
main.write_text(
    """package vn.hungtrieu.mylibrarian.android

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import androidx.activity.enableEdgeToEdge
import androidx.annotation.Keep
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileInputStream

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  companion object {
    /**
     * Mở trình cài đặt hệ thống cho file APK đã tải (tự cập nhật).
     * Nhận Context trực tiếp từ Rust (ndk_context) — không phụ thuộc WeakReference
     * của Activity (bản cũ có thể null/khác vòng đời khi gọi từ thread nền).
     * Trả "ok" khi đã mở trình cài, "permission" khi cần cấp quyền cài app trước,
     * hoặc "error|<bước>|<ClassName>: <message>" nguyên văn để hiện trong app.
     */
    // R8 từng đổi tên/xoá hàm này trong bản release (chỉ gọi qua JNI reflection)
    // khiến app crash khi bấm Cập nhật — @Keep + rule ProGuard ở dưới giữ nguyên tên.
    @Keep
    @JvmStatic
    fun installApk(context: Context, path: String): String {
      var step = "kiểm tra quyền cài app"
      return try {
        if (!context.packageManager.canRequestPackageInstalls()) {
          step = "mở màn hình cấp quyền cài app"
          try {
            val intent = Intent(
              Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
              Uri.parse("package:" + context.packageName)
            )
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
          } catch (e: Throwable) {
            // Một số ROM (HyperOS/MIUI) không có màn hình trên: mở trang thông tin app.
            step = "mở trang thông tin app để cấp quyền cài"
            val intent = Intent(
              Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
              Uri.parse("package:" + context.packageName)
            )
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
          }
          return "permission"
        }
        step = "kiểm tra file APK đã tải"
        val src = File(path)
        if (!src.exists()) return "error|$step|FileNotFound: $path"
        if (src.length() < 1024 * 1024) return "error|$step|FileTooSmall: ${src.length()} byte"
        FileInputStream(src).use { input ->
          val magic = ByteArray(2)
          if (input.read(magic) != 2 || magic[0] != 0x50.toByte() || magic[1] != 0x4B.toByte()) {
            return "error|$step|NotApk: file tải về không phải APK (thiếu chữ ký ZIP)"
          }
        }
        // FileProvider chỉ chia sẻ được files/ (files-path); APK tải về nằm ở
        // app_data_dir (ngoài files/) nên chép vào filesDir trước khi lấy URI.
        step = "chép APK vào filesDir"
        val file = File(context.filesDir, "muninn-update.apk")
        if (src.canonicalPath != file.canonicalPath) src.copyTo(file, overwrite = true)
        step = "lấy URI FileProvider"
        val uri = FileProvider.getUriForFile(
          context, context.packageName + ".fileprovider", file
        )
        step = "mở trình cài đặt"
        val intent = Intent(Intent.ACTION_VIEW)
        intent.setDataAndType(uri, "application/vnd.android.package-archive")
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
          context.startActivity(intent)
        } catch (e: ActivityNotFoundException) {
          step = "mở trình cài đặt (ACTION_INSTALL_PACKAGE)"
          @Suppress("DEPRECATION")
          val fallback = Intent(Intent.ACTION_INSTALL_PACKAGE)
          fallback.setDataAndType(uri, "application/vnd.android.package-archive")
          fallback.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          context.startActivity(fallback)
        }
        "ok"
      } catch (e: Throwable) {
        "error|$step|${e.javaClass.name}: ${e.message ?: "(không có message)"}"
      }
    }
  }
}
"""
)
print("MainActivity: installApk")

# 4. build.gradle.kts — ký chung debug + release
gradle = APP / "build.gradle.kts"
s = gradle.read_text()
signing = """    // librarian: shared debug signing start
    signingConfigs {
        create("librarianShared") {
            storeFile = file("../../../android/debug.keystore")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }
    // librarian: shared debug signing end
"""
if "librarianShared" not in s:
    s = s.replace("android {\n", "android {\n" + signing, 1)
else:
    # Đường dẫn tuyệt đối của máy build cũ → tương đối để CI dùng được.
    s = re.sub(
        r'storeFile = file\("[^"]*debug\.keystore"\)',
        'storeFile = file("../../../android/debug.keystore")',
        s,
    )
if 'getByName("debug") {\n            signingConfig' not in s:
    s = s.replace(
        'getByName("debug") {',
        'getByName("debug") {\n            signingConfig = signingConfigs.getByName("librarianShared")',
        1,
    )
if 'getByName("release") {\n            signingConfig' not in s:
    s = s.replace(
        'getByName("release") {',
        'getByName("release") {\n            signingConfig = signingConfigs.getByName("librarianShared")',
        1,
    )
gradle.write_text(s)
print("build.gradle.kts: signing debug + release")

# 5. Tên hiển thị Muninn + nền adaptive icon biển đêm (productName đã là Muninn,
#    vá thêm ở đây để project gen cũ còn strings "My Librarian" cũng đúng).
strings = APP / "src/main/res/values/strings.xml"
if strings.is_file():
    t = strings.read_text()
    t = re.sub(r'(<string name="(?:app_name|main_activity_title)">)[^<]*(</string>)', r'\1"Muninn"\2', t)
    strings.write_text(t)
    print("strings: app_name=Muninn")
bg = APP / "src/main/res/drawable/ic_launcher_background.xml"
if bg.is_file():
    bg.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<vector xmlns:android="http://schemas.android.com/apk/res/android"\n'
        '    android:width="108dp" android:height="108dp"\n'
        '    android:viewportWidth="108" android:viewportHeight="108">\n'
        '    <path android:fillColor="#071426" android:pathData="M0,0h108v108h-108z" />\n'
        '</vector>\n'
    )
    print("ic_launcher_background: navy bien dem")

# 5b. Icon Muninn cho mọi density. Legacy launcher 48dp; adaptive foreground/background
#     108dp. Foreground thu icon còn 72% và đặt giữa nền trong suốt để mask tròn/squircle
#     của Android không cắt mất quạ/sách; background là navy biển đêm đặc.
try:
    from PIL import Image
except ImportError:
    sys.exit("Thiếu Pillow để resize icon Muninn — chạy: python3 -m pip install Pillow")
icon_src = ROOT / "crates/ipad/icons/icon.png"
if not icon_src.is_file():
    sys.exit(f"Không thấy icon nguồn {icon_src}")
icon = Image.open(icon_src).convert("RGBA")
res = APP / "src/main/res"
densities = {
    "mdpi": (48, 108),
    "hdpi": (72, 162),
    "xhdpi": (96, 216),
    "xxhdpi": (144, 324),
    "xxxhdpi": (192, 432),
}
for density, (legacy_size, adaptive_size) in densities.items():
    folder = res / f"mipmap-{density}"
    folder.mkdir(parents=True, exist_ok=True)
    legacy = icon.resize((legacy_size, legacy_size), Image.LANCZOS)
    legacy.save(folder / "ic_launcher.png")
    legacy.save(folder / "ic_launcher_round.png")

    foreground = Image.new("RGBA", (adaptive_size, adaptive_size), (0, 0, 0, 0))
    inner_size = round(adaptive_size * 0.72)
    inner = icon.resize((inner_size, inner_size), Image.LANCZOS)
    offset = (adaptive_size - inner_size) // 2
    foreground.alpha_composite(inner, (offset, offset))
    foreground.save(folder / "ic_launcher_foreground.png")

    background = Image.new("RGBA", (adaptive_size, adaptive_size), (7, 20, 38, 255))
    background.save(folder / "ic_launcher_background.png")

anydpi = res / "mipmap-anydpi-v26"
anydpi.mkdir(parents=True, exist_ok=True)
adaptive_xml = (
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
    '    <background android:drawable="@mipmap/ic_launcher_background" />\n'
    '    <foreground android:drawable="@mipmap/ic_launcher_foreground" />\n'
    '</adaptive-icon>\n'
)
(anydpi / "ic_launcher.xml").write_text(adaptive_xml)
(anydpi / "ic_launcher_round.xml").write_text(adaptive_xml)
# Vector foreground mặc định của Tauri không còn được tham chiếu; xoá để không lẫn logo cũ.
stale_foreground = res / "drawable-v24/ic_launcher_foreground.xml"
if stale_foreground.is_file():
    stale_foreground.unlink()
# Manifest phải khai roundIcon, nếu không launcher tròn vẫn có thể lấy icon mặc định.
manifest_text = mf.read_text()
if "android:roundIcon" not in manifest_text:
    manifest_text = manifest_text.replace(
        'android:icon="@mipmap/ic_launcher"',
        'android:icon="@mipmap/ic_launcher"\n        android:roundIcon="@mipmap/ic_launcher_round"',
        1,
    )
    mf.write_text(manifest_text)
print("icon: Muninn cho moi density + adaptive icon")

# 6. ProGuard/R8: giữ installApk (gọi qua JNI reflection, R8 không thấy tham chiếu
#    nên từng đổi tên/xoá → NoSuchMethodError → crash khi bấm Cập nhật).
pg = APP / "proguard-rules.pro"
if pg.is_file():
    t = pg.read_text()
    keep = "-keep class vn.hungtrieu.mylibrarian.android.MainActivity { public static java.lang.String installApk(android.content.Context, java.lang.String); }"
    # Xoá rule cũ (chữ ký 1 tham số) nếu project gen còn sót, rồi ghi rule mới.
    t = "\n".join(line for line in t.splitlines() if "installApk" not in line)
    pg.write_text(t + "\n" + keep + "\n")
    print("proguard: keep installApk(Context, String)")

print("patch-android-gen xong")
