import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import EmbedApp from "./embed/EmbedApp";
import App from "./App";
import { AuthProvider } from "./auth";
import "./styles.css";

const isEmbed = window.location.pathname === "/embed" || window.location.pathname.startsWith("/embed/");

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      {isEmbed ? (
        // Embedded mode: no standalone auth/session, dashboard or navigation. It authenticates with a host-issued token.
        <Routes>
          <Route path="/embed" element={<EmbedApp />} />
          <Route path="/embed/:documentId" element={<EmbedApp />} />
        </Routes>
      ) : (
        <AuthProvider>
          <App />
        </AuthProvider>
      )}
    </BrowserRouter>
  </React.StrictMode>
);
