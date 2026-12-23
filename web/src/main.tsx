import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import "./index.css";
import App from "./App";
import { CrashScreen } from "./components/CrashScreen";

// App has the routes. This kind of router is what lets a page ask before it is left (useBeforeLeave).
const router = createBrowserRouter([{ path: "*", element: <App />, errorElement: <CrashScreen /> }]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
