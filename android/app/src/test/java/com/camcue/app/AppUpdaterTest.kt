package com.camcue.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AppUpdaterTest {
    @Test
    fun versionCodeMatchesGradle() {
        // app/build.gradle.kts: major*10000 + minor*100 + patch
        assertEquals(107L, AppUpdater.versionCodeOf("0.1.7"))
        assertEquals(4L, AppUpdater.versionCodeOf("v0.0.4"))
        assertEquals(10000L, AppUpdater.versionCodeOf("1.0.0"))
        assertEquals(1210L, AppUpdater.versionCodeOf(" 0.12.10 "))
    }

    @Test
    fun rejectsOtherFormats() {
        assertNull(AppUpdater.versionCodeOf(""))
        assertNull(AppUpdater.versionCodeOf("0.1"))
        assertNull(AppUpdater.versionCodeOf("0.1.7-beta"))
        assertNull(AppUpdater.versionCodeOf("0.123.0"))
    }
}
