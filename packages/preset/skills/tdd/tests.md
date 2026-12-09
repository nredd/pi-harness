# Good and Bad Tests

Each pair shows the anti-pattern named in [SKILL.md](SKILL.md) next to its fix. The examples are TypeScript, then Python (`pytest`) and Rust (`cargo nextest run`) for the same idea.

## Good tests

Integration-style: test through real interfaces, not mocks of internal parts. The test reads like a specification, uses the public interface only, survives internal refactors, and describes WHAT, not HOW.

```typescript
// GOOD: observable behavior
test("user can checkout with valid cart", async () => {
  const cart = createCart();
  cart.add(product);
  const result = await checkout(cart, paymentMethod);
  expect(result.status).toBe("confirmed");
});
```

```python
# GOOD: observable behavior
def test_user_can_checkout_with_valid_cart() -> None:
    cart = create_cart()
    cart.add(PRODUCT)
    assert checkout(cart, PAYMENT_METHOD).status == "confirmed"
```

```rust
// GOOD: observable behavior
#[test]
fn user_can_checkout_with_valid_cart() {
    let mut cart = Cart::new();
    cart.add(product());
    assert_eq!(checkout(&cart, &payment_method()).status, Status::Confirmed);
}
```

## Implementation-coupled

Red flags: mocking internal collaborators, testing private methods, asserting call counts or order, verifying through external means instead of the interface, or a test that breaks on a refactor with no behavior change.

```typescript
// BAD: pins an internal call
test("checkout calls paymentService.process", async () => {
  const mockPayment = jest.mock(paymentService);
  await checkout(cart, payment);
  expect(mockPayment.process).toHaveBeenCalledWith(cart.total);
});

// BAD: bypasses the interface to verify
test("createUser saves to database", async () => {
  await createUser({ name: "Alice" });
  const row = await db.query("SELECT * FROM users WHERE name = ?", ["Alice"]);
  expect(row).toBeDefined();
});

// GOOD: verifies through the interface
test("createUser makes user retrievable", async () => {
  const user = await createUser({ name: "Alice" });
  const retrieved = await getUser(user.id);
  expect(retrieved.name).toBe("Alice");
});
```

```python
# BAD: pins an internal call
def test_checkout_calls_process(mocker) -> None:
    process = mocker.patch("shop.payment.process")
    checkout(cart, payment)
    process.assert_called_once_with(cart.total)

# GOOD: verifies through the interface
def test_create_user_makes_user_retrievable() -> None:
    user = create_user(name="Alice")
    assert get_user(user.id).name == "Alice"
```

## Tautological

The expected value restates the implementation, so the test passes by construction.

```typescript
// BAD: expected value is recomputed the way the code computes it
test("calculateTotal sums line items", () => {
  const items = [{ price: 10 }, { price: 5 }];
  const expected = items.reduce((sum, i) => sum + i.price, 0);
  expect(calculateTotal(items)).toBe(expected);
});

// GOOD: expected value is an independent, known literal
test("calculateTotal sums line items", () => {
  expect(calculateTotal([{ price: 10 }, { price: 5 }])).toBe(15);
});
```

```python
# BAD
assert calculate_total(items) == sum(i.price for i in items)

# GOOD
assert calculate_total([Item(price=10), Item(price=5)]) == 15
```

```rust
// BAD
assert_eq!(calculate_total(&items), items.iter().map(|i| i.price).sum::<u32>());

// GOOD
assert_eq!(calculate_total(&[item(10), item(5)]), 15);
```
