package com.acme.service

import com.acme.repo.InMemoryUserRepository
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class UserServiceTest {
    private val service = UserService(InMemoryUserRepository())

    @Test
    fun `creates a user with a slug id`() {
        assertEquals("ada-lovelace", service.create("Ada Lovelace").id)
    }

    @Test
    fun describesMissingUser() {
        assertEquals("missing", service.describe("nobody"))
    }
}
