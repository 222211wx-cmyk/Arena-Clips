import assert from 'node:assert';
import { rank, allowance } from './discover.js';
const now = Date.parse('2026-12-25');
const post = (id, domain, likes = 0, content = '') => ({ id, domain, likes, content, mediaUrl: '/x.mp4', createdAt: '2026-12-20' });
const items = { posts: [post(1, 'music'), post(2, 'sport'), post(3, 'general')], events: [] };
assert.equal(rank(items, [], now)[0].id, 2);                                   // the audience starts with sport
assert.equal(rank(items, ['un concert', 'nouvelle musique', '#rap'], now)[0].id, 1); // their activity changes the order
assert.deepEqual([0, 2, 3, 6, 60].map(allowance), [1, 1, 2, 3, 3]);
console.log('discover ok');
