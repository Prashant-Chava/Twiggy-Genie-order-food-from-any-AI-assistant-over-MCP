import { Router } from 'express';
import {
  cancelOrder,
  listOrders,
  placeOrder,
  previewOrder,
  trackOrder
} from '../services/order.service.js';
import { subscribeOrderEvents } from '../services/simulator.service.js';
import { requireAuth } from './middleware/auth.js';

export const orderRouter = Router();

orderRouter.use(requireAuth);

orderRouter.post('/preview', async (req, res, next) => {
  try {
    const preview = await previewOrder(req.user!);
    res.json(preview);
  } catch (err) {
    next(err);
  }
});

orderRouter.post('/', async (req, res, next) => {
  try {
    const order = await placeOrder(req.user!, req.body);
    res.status(201).json(order);
  } catch (err) {
    next(err);
  }
});

orderRouter.get('/', async (req, res, next) => {
  try {
    const orders = await listOrders(req.user!);
    res.json({ orders });
  } catch (err) {
    next(err);
  }
});

orderRouter.get('/:id', async (req, res, next) => {
  try {
    const order = await trackOrder(req.user!, req.params.id);
    res.json(order);
  } catch (err) {
    next(err);
  }
});

orderRouter.post('/:id/cancel', async (req, res, next) => {
  try {
    const cancelled = await cancelOrder(req.user!, req.params.id);
    res.json(cancelled);
  } catch (err) {
    next(err);
  }
});

orderRouter.get('/:id/events', async (req, res, next) => {
  try {
    const order = await trackOrder(req.user!, req.params.id);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    res.write(`data: ${JSON.stringify({ order_id: order.order_id, status: order.status, updated_at: order.updated_at })}\n\n`);

    if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
      res.end();
      return;
    }

    const unsubscribe = subscribeOrderEvents(order.order_id, (ev) => {
      res.write(`data: ${JSON.stringify({ order_id: ev.orderId, status: ev.status, updated_at: ev.updatedAt })}\n\n`);
      if (ev.status === 'DELIVERED' || ev.status === 'CANCELLED') {
        unsubscribe();
        res.end();
      }
    });

    req.on('close', () => {
      unsubscribe();
      res.end();
    });
  } catch (err) {
    next(err);
  }
});
