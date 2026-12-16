package com.getinfinitary.app

import android.app.Application
import android.view.View
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.requestFocus
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * INF-14080: in Android run 49750993623 two journeys tapped a field about 0.8 s after the keyboard closed, and the keyboard
 * never came up. A field whose keyboard never came gets it, and a keyboard the person closed stays closed.
 */
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35], qualifiers = "w411dp-h891dp-xxhdpi")
class KeyboardComesUpTest {
    @get:Rule val compose = createComposeRule()

    /**
     * Android 16's keyboard as the API 36 emulator's runs read it: once it lost a field's ask, each further show left it down
     * for as long as the run waited, and a hide followed by a show brought it up, every time.
     */
    private class AndroidKeyboard : SoftKeyboard {
        var up = false
        var lost = false
        override fun up(view: View) = up
        override fun hide(view: View) { up = false; lost = false }
        override fun show(view: View) { if (!lost) up = true }
    }

    private val keyboard = AndroidKeyboard()

    @Before fun screen() = compose.setContent {
        KeyboardComesUp(keyboard) {
            Column {
                var words by remember { mutableStateOf("Hold the four builds") }
                BasicTextField(words, { words = it }, Modifier.testTag("card-reply"))
                Box(Modifier.size(48.dp).testTag("workspace").focusable())
            }
        }
    }

    /** Taps the field; `lost` says whether Android loses its ask, as it does in that moment after the keyboard closed. */
    private fun tapReply(lost: Boolean) {
        keyboard.lost = lost
        keyboard.up = !lost
        compose.onNodeWithTag("card-reply").performClick()
        compose.onNodeWithTag("card-reply").assertIsFocused()
    }

    private fun pass(millis: Long) {
        compose.mainClock.advanceTimeBy(millis)
        compose.waitForIdle()
    }

    @Test fun aFieldWhoseKeyboardNeverCameGetsIt() {
        tapReply(lost = true)
        assertFalse(keyboard.up)
        pass(1_000)
        assertTrue("The keyboard never came up for the field that asked for it", keyboard.up)
    }

    @Test fun aKeyboardThePersonClosedStaysClosed() {
        tapReply(lost = false)
        pass(100)
        // Back closes the keyboard and leaves the caret in the field.
        keyboard.up = false
        pass(3_000)
        assertFalse("The keyboard the person closed came back", keyboard.up)
    }

    @Test fun aFieldLeftBeforeItsKeyboardCameAsksForNone() {
        tapReply(lost = true)
        pass(300)
        compose.onNodeWithTag("workspace").requestFocus().assertIsFocused()
        pass(3_000)
        assertFalse("The keyboard came up with no field to type in", keyboard.up)
    }
}
