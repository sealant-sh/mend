"""The checkout a customer walks through: cart, address, payment, confirmation."""

import orders

ROUTES = {}


def route(method, path):
    def register(handler):
        ROUTES[(method, path)] = handler
        return handler

    return register


@route("GET", "/cart")
def view_cart(db, order_id, body):
    """Step 1: the cart page lists the order's lines and its total."""
    return {"lines": db.order_lines(order_id), "total_cents": db.get_order(order_id)["total_cents"]}


@route("POST", "/cart/lines")
def add_to_cart(db, order_id, body):
    db.add_line(order_id, body["sku"], body.get("quantity", 1), body["price_cents"])
    return view_cart(db, order_id, body)


@route("POST", "/checkout/address")
def submit_address(db, order_id, body):
    """Step 2: the address form places the order; an empty cart is sent back to /cart."""
    try:
        orders.place_order(db, order_id, body["address"])
    except orders.TransitionRefused:
        return {"redirect": "/cart", "error": "Your cart is empty"}
    return {"redirect": "/checkout/payment"}


@route("POST", "/checkout/payment")
def submit_payment(db, order_id, body):
    """Step 3: payment; a declined or wrong amount stays on the payment page."""
    if body.get("declined"):
        return {"redirect": "/checkout/payment", "error": "Card declined"}
    try:
        orders.pay_order(db, order_id, body)
    except orders.TransitionRefused as refused:
        return {"redirect": "/checkout/payment", "error": str(refused)}
    return {"redirect": f"/orders/{order_id}"}


@route("GET", "/orders/<id>")
def confirmation(db, order_id, body):
    """Step 4: the confirmation page shows the paid order."""
    return db.get_order(order_id)


@route("POST", "/orders/<id>/cancel")
def cancel(db, order_id, body):
    orders.cancel_order(db, order_id)
    return {"redirect": f"/orders/{order_id}"}
