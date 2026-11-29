import { notifyUsersInBackground } from '../../shared/push/push.service.js';
import { ORDER_TIME_SLOTS } from './order.constants.js';

// Just what the messages need; every order the service returns has at least this
type NotifiableOrder = {
  id: string;
  buyerId: string;
  deliveryDate: Date;
  timeSlot: string;
  fulfilmentType: string;
  totalAmount: { toString(): string };
  contactName: string | null;
  items: { productName: string; quantity: number; unit: string }[];
  farmer: { farmName: string; userId: string };
};

// A delivery day is a calendar date stored as UTC midnight
const dayFormat = new Intl.DateTimeFormat('en-IN', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});

const when = (order: NotifiableOrder) => {
  const slot = ORDER_TIME_SLOTS.find(({ id }) => id === order.timeSlot)?.label ?? order.timeSlot;
  return `${dayFormat.format(order.deliveryDate)}, ${slot}`;
};

const money = (amount: { toString(): string }) =>
  `₹${Number(amount.toString()).toLocaleString('en-IN')}`;

// "Tomato × 2, Banana × 1 and 2 more"
const itemsLine = (order: NotifiableOrder) => {
  const shown = order.items.slice(0, 2).map((item) => `${item.productName} × ${item.quantity}`);
  const more = order.items.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
};

const data = (order: NotifiableOrder) => ({ orderId: order.id });

export const notifyNewOrders = (orders: NotifiableOrder[]) => {
  for (const order of orders) {
    const how = order.fulfilmentType === 'PICKUP' ? 'Pickup' : 'Delivery';
    notifyUsersInBackground([order.farmer.userId], {
      title: `New order from ${order.contactName ?? 'a buyer'} · ${money(order.totalAmount)}`,
      body: `${itemsLine(order)}. ${how} ${when(order)}. Tap to confirm.`,
      data: data(order),
    });
  }
};

export const notifyStatusChanged = (order: NotifiableOrder, status: 'CONFIRMED' | 'COMPLETED') => {
  notifyUsersInBackground([order.buyerId], {
    title: status === 'CONFIRMED' ? 'Order confirmed' : 'Order completed',
    body:
      status === 'CONFIRMED'
        ? `${order.farmer.farmName} confirmed your order for ${when(order)}.`
        : `Your order from ${order.farmer.farmName} is complete. Thank you!`,
    data: data(order),
  });
};

export const notifyCancelled = (
  order: NotifiableOrder,
  cancelledBy: 'BUYER' | 'FARMER' | 'ADMIN',
  reason?: string
) => {
  const why = reason ? ` Reason: ${reason}` : '';

  if (cancelledBy === 'BUYER') {
    notifyUsersInBackground([order.farmer.userId], {
      title: 'Order cancelled by the buyer',
      body: `${order.contactName ?? 'A buyer'} cancelled their order for ${when(order)}: ${itemsLine(order)}.`,
      data: data(order),
    });
    return;
  }

  notifyUsersInBackground([order.buyerId], {
    title: 'Order cancelled',
    body: `Your order from ${order.farmer.farmName} for ${when(order)} was cancelled.${why}`,
    data: data(order),
  });

  // The farmer didn't do it, so they need telling too
  if (cancelledBy === 'ADMIN') {
    notifyUsersInBackground([order.farmer.userId], {
      title: 'Order cancelled by an admin',
      body: `The order for ${when(order)} (${itemsLine(order)}) was cancelled.${why}`,
      data: data(order),
    });
  }
};
