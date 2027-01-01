package com.example.shop;

import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;

@RestControllerAdvice
public class ShopErrors {
    @ExceptionHandler
    public ResponseEntity<Map<String, String>> refused(ShopException e) {
        return ResponseEntity.status(e.status()).body(Map.of("error", e.getMessage()));
    }

    @ExceptionHandler
    public ResponseEntity<Map<String, String>> wrongParameter(MethodArgumentTypeMismatchException e) {
        return ResponseEntity.badRequest().body(Map.of("error", e.getName() + " is wrong"));
    }

    @ExceptionHandler
    public ResponseEntity<Map<String, String>> wrongBody(HttpMessageNotReadableException e) {
        return ResponseEntity.badRequest().body(Map.of("error", "the body cannot be read"));
    }
}
