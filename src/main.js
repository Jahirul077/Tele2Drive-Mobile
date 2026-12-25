import './ui/styles.css';
import { startApp } from './ui/app.js';

startApp().catch((err) => {
  console.error('Tele2Drive Mobile startup failed:', err);
});
