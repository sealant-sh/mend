"""The order lifecycle: the states an order's `orders.status` moves through, and what moves it."""

CART = "cart"
PLACED = "placed"
PAID = "paid"
SHIPPED = "shipped"
DELIVERED = "delivered"
CANCELLED = "cancelled"

TERMINAL = {DELIVERED, CANCELLED}


class TransitionRefused(Exception):
    pass


def _move(db, order_id, allowed_from, to):
    order = db.get_order(order_id)
    if order["status"] not in allowed_from:
        raise TransitionRefused(f"{order['status']} -> {to}")
    db.set_status(order_id, to)
    return to


def place_order(db, order_id, address):
    """Checkout: a cart with at least one line and an address becomes a placed order."""
    if not db.order_lines(order_id):
        raise TransitionRefused("empty cart")
    db.set_address(order_id, address)
    return _move(db, order_id, {CART}, PLACED)


def pay_order(db, order_id, payment):
    """Payment captured for the order's total."""
    if payment["amount_cents"] != db.get_order(order_id)["total_cents"]:
        raise TransitionRefused("amount does not match the total")
    return _move(db, order_id, {PLACED}, PAID)


def ship_order(db, order_id):
    return _move(db, order_id, {PAID}, SHIPPED)


def deliver_order(db, order_id):
    return _move(db, order_id, {SHIPPED}, DELIVERED)


def cancel_order(db, order_id):
    """A customer can cancel until the order ships."""
    return _move(db, order_id, {CART, PLACED, PAID}, CANCELLED)
