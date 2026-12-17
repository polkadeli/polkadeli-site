// Soft-launch switches.
// Set a feature to false to hide it everywhere on the site; set it back to true to turn it on.
// After changing a switch, commit and push: Netlify rebuilds the site in about a minute.
export const features = {
  onlineOrdering: true, // /order page, "Order for pick-up" buttons and the Pick-up choice under Order now.
  //                       Off: menu pages show "Call to order" with the Silver Spring number instead.
  orderingPaused: false, // Temporary pause (grill broken, 2026-12-05). True: all order buttons (deli, platters, Uber Eats) open a
  //                       "temporarily not available" pop-up, both order pages show the same message and
  //                       checkout refuses payments. Set to false to take orders again.
  shop: true, //           Shop page and its link in the menu.
  polish: true, //         Polish version (/pl/) and the EN | PL switch.
};
