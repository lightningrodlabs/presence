package org.lightningrodlabs.presence

import android.graphics.Color
import android.os.Bundle
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // The window is edge to edge (Android 15 and later enforce it), and the
    // page does not read safe-area insets. Keep the webview clear of the
    // status bar, the navigation bar, a display cutout and the keyboard, and
    // paint the strips behind them in the page's own background color.
    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(Color.parseColor("#2b304a"))
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.CONSUMED
    }
  }
}
