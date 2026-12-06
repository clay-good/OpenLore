package com.acme.service

import com.acme.repo.InMemoryUserRepository
import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.shouldBe

class UserServiceSpec : StringSpec({
    "find returns null for an unknown id" {
        UserService(InMemoryUserRepository()).find("x") shouldBe null
    }

    "safeDescribe falls back" {
        UserService(InMemoryUserRepository()).safeDescribe("x") shouldBe "none"
    }
})
