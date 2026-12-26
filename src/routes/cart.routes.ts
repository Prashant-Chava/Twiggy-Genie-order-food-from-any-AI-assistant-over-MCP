import { Router } from 'express';
import { addToCart, clearCart, viewCart } from '../services/cart.service.js';
import { requireAuth } from './middleware/auth.js';

export const cartRouter = Router();

cartRouter.use(requireAuth);

cartRouter.get('/', async (req, res, next) => {
  try {
    const cart = await viewCart(req.user!);
    res.json(cart);
  } catch (err) {
    next(err);
  }
});

cartRouter.post('/items', async (req, res, next) => {
  try {
    const cart = await addToCart(req.user!, req.body);
    res.json(cart);
  } catch (err) {
    next(err);
  }
});

cartRouter.delete('/items/:dishId', async (req, res, next) => {
  try {
    const cart = await addToCart(req.user!, { dish_id: req.params.dishId, quantity: 0 });
    res.json(cart);
  } catch (err) {
    next(err);
  }
});

cartRouter.delete('/', async (req, res, next) => {
  try {
    await clearCart(req.user!);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});
