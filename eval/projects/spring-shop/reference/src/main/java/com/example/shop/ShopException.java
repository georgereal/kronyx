package com.example.shop;

import org.springframework.http.HttpStatus;

/** A request that is refused, and how it is answered. */
public class ShopException extends RuntimeException {
    private final HttpStatus status;

    public ShopException(HttpStatus status, String message) {
        super(message);
        this.status = status;
    }

    public HttpStatus status() {
        return status;
    }
}
