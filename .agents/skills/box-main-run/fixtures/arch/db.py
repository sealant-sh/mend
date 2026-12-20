"""Queries against schema.sql, one function per statement."""

GET_ORDER = "SELECT id, customer_id, status, shipping_address, total_cents FROM orders WHERE id = %s"
ORDER_LINES = "SELECT sku, quantity, price_cents FROM order_lines WHERE order_id = %s"
ADD_LINE = (
    "INSERT INTO order_lines (order_id, sku, quantity, price_cents) VALUES (%s, %s, %s, %s) "
    "ON CONFLICT (order_id, sku) DO UPDATE SET quantity = order_lines.quantity + EXCLUDED.quantity"
)
SET_TOTAL = (
    "UPDATE orders SET total_cents = "
    "(SELECT COALESCE(SUM(quantity * price_cents), 0) FROM order_lines WHERE order_id = %s) WHERE id = %s"
)
SET_STATUS = "UPDATE orders SET status = %s, updated_at = now() WHERE id = %s"
SET_ADDRESS = "UPDATE orders SET shipping_address = %s WHERE id = %s"
CUSTOMER_ORDERS = "SELECT id, status, total_cents FROM orders WHERE customer_id = %s AND status <> 'cart'"


class Db:
    def __init__(self, cursor):
        self.cursor = cursor

    def _one(self, sql, *args):
        self.cursor.execute(sql, args)
        row = self.cursor.fetchone()
        return dict(zip([c[0] for c in self.cursor.description], row)) if row else None

    def _all(self, sql, *args):
        self.cursor.execute(sql, args)
        names = [c[0] for c in self.cursor.description]
        return [dict(zip(names, row)) for row in self.cursor.fetchall()]

    def get_order(self, order_id):
        return self._one(GET_ORDER, order_id)

    def order_lines(self, order_id):
        return self._all(ORDER_LINES, order_id)

    def add_line(self, order_id, sku, quantity, price_cents):
        self.cursor.execute(ADD_LINE, (order_id, sku, quantity, price_cents))
        self.cursor.execute(SET_TOTAL, (order_id, order_id))

    def set_status(self, order_id, status):
        self.cursor.execute(SET_STATUS, (status, order_id))

    def set_address(self, order_id, address):
        self.cursor.execute(SET_ADDRESS, (address, order_id))

    def customer_orders(self, customer_id):
        return self._all(CUSTOMER_ORDERS, customer_id)
