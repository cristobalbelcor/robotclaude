#!/bin/sh
# Túnel SSH inverso: la Pi (servidor-puente) recibe en su 127.0.0.1:8161 lo que sirve el Mac en 127.0.0.1:8160.
exec ssh -N -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes \
  -R 127.0.0.1:8161:127.0.0.1:8160 usuario@servidor-puente
