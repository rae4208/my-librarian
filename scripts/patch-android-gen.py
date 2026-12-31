#!/usr/bin/env python3
"""Vá thư mục gen/android do Tauri sinh ra (không commit vào git):
- AndroidManifest: quyền REQUEST_INSTALL_PACKAGES (tự cập nhật APK).
- file_paths.xml: thêm files-path để FileProvider chia sẻ APK đã tải trong vùng dữ liệu app.
- MainActivity.kt: hàm installApk() mở trình cài đặt hệ thống qua FileProvider,
  chưa có quyền cài app thì mở màn hình cấp quyền và trả "permission".
- build.gradle.kts: ký debug + release bằng keystore chung crates/ipad/android/debug.keystore
  (đường dẫn tương đối, CI giải mã keystore từ secret vào đúng chỗ đó).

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

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import androidx.activity.enableEdgeToEdge
import androidx.annotation.Keep
import androidx.core.content.FileProvider
import java.io.File
import java.lang.ref.WeakReference

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    instance = WeakReference(this)
  }

  companion object {
    private var instance: WeakReference<MainActivity>? = null

    /**
     * Mở trình cài đặt hệ thống cho file APK đã tải (tự cập nhật).
     * Trả "ok" khi đã mở trình cài, "permission" khi cần cấp quyền cài app trước
     * (đã mở màn hình cấp quyền — cấp xong bấm Cập nhật lại), hoặc thông báo lỗi.
     */
    // R8 từng đổi tên/xoá hàm này trong bản release (chỉ gọi qua JNI reflection)
    // khiến app crash khi bấm Cập nhật — @Keep + rule ProGuard ở dưới giữ nguyên tên.
    @Keep
    @JvmStatic
    fun installApk(path: String): String {
      val activity = instance?.get() ?: return "App chưa sẵn sàng, thử lại sau"
      return try {
        if (!activity.packageManager.canRequestPackageInstalls()) {
          val intent = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:" + activity.packageName)
          )
          intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          activity.startActivity(intent)
          return "permission"
        }
        val src = File(path)
        if (!src.exists()) return "Không thấy file cập nhật đã tải"
        // FileProvider chỉ chia sẻ được files/ (files-path); APK tải về nằm ở
        // app_data_dir (ngoài files/) nên chép vào filesDir trước khi lấy URI.
        val file = File(activity.filesDir, "muninn-update.apk")
        if (src.canonicalPath != file.canonicalPath) src.copyTo(file, overwrite = true)
        val uri = FileProvider.getUriForFile(
          activity, activity.packageName + ".fileprovider", file
        )
        val intent = Intent(Intent.ACTION_VIEW)
        intent.setDataAndType(uri, "application/vnd.android.package-archive")
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        activity.startActivity(intent)
        "ok"
      } catch (e: Throwable) {
        e.message ?: "Không mở được trình cài đặt"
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
    t = bg.read_text().replace("#3DDC84", "#071426")
    bg.write_text(t)
    print("ic_launcher_background: navy bien dem")

# 6. ProGuard/R8: giữ installApk (gọi qua JNI reflection, R8 không thấy tham chiếu
#    nên từng đổi tên/xoá → NoSuchMethodError → crash khi bấm Cập nhật).
pg = APP / "proguard-rules.pro"
if pg.is_file():
    t = pg.read_text()
    keep = "-keep class vn.hungtrieu.mylibrarian.android.MainActivity { public static java.lang.String installApk(java.lang.String); }"
    if "installApk" not in t:
        pg.write_text(t + "\n" + keep + "\n")
        print("proguard: keep installApk")

print("patch-android-gen xong")
