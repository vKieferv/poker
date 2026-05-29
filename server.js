const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());

// ESTO FALTABA: Permitir que Express lea tu index.html correctamente
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: "*", methods: ["GET", "POST"] }
});

const salas = {};

io.on('connection', (socket) => {
    console.log(`🟢 Nuevo jugador conectado. ID: ${socket.id}`);

    // ==========================================
    // 1. EVENTO: CREAR SALA
    // ==========================================
    socket.on('crear_sala', (datos) => {
        const { nombreSala, password, nombreJugador } = datos;
        let saldoInicial = parseInt(datos.saldoInicial);
        if (isNaN(saldoInicial) || saldoInicial < 1000) saldoInicial = 1000;

        if (salas[nombreSala]) {
            return socket.emit('error_sala', { mensaje: 'Ese nombre de sala ya está en uso.' });
        }

        salas[nombreSala] = {
            creadorId: socket.id,
            password: password,
            saldoInicial: saldoInicial,
            jugadores: [],
            estado: 'esperando',
            dealerIndex: -1
        };

        console.log(`🏠 Sala creada: ${nombreSala}`);
        unirJugadorASala(socket, nombreSala, password, nombreJugador);
    });

    // ==========================================
    // 2. EVENTO: UNIRSE A SALA
    // ==========================================
    socket.on('unirse_sala', (datos) => {
        unirJugadorASala(socket, datos.nombreSala, datos.password, datos.nombreJugador);
    });

    // ==========================================
    // 3. EVENTO: INICIAR PARTIDA
    // ==========================================
    socket.on('iniciar_partida', (nombreSala) => {
        const sala = salas[nombreSala];
        if (sala && sala.creadorId === socket.id && sala.jugadores.length >= 2) {
            sala.estado = 'jugando';
            sala.dealerIndex = 0; 
            iniciarNuevaMano(nombreSala);
        }
    });

    // ==========================================
    // 4. EVENTO: REPARTIR SIGUIENTE MANO (LOOP)
    // ==========================================
    socket.on('siguiente_mano', (nombreSala) => {
        const sala = salas[nombreSala];
        if (sala && sala.creadorId === socket.id && sala.fase === 'showdown') {
            do {
                sala.dealerIndex = (sala.dealerIndex + 1) % sala.jugadores.length;
            } while (sala.jugadores[sala.dealerIndex].estado === 'eliminado');

            iniciarNuevaMano(nombreSala);
        }
    });

    // ==========================================
    // 5. EVENTO: ACCIONES (Fold, Call, Raise)
    // ==========================================
    socket.on('realizar_accion', (datos) => {
        const { nombreSala, accion, monto } = datos;
        const sala = salas[nombreSala];
        if (!sala || sala.fase === 'showdown') return;

        const jugador = sala.jugadores[sala.turnoActual];
        if (jugador.id !== socket.id) return;

        sala.jugadoresQueActuaron++;

        if (accion === 'fold') {
            jugador.estado = 'retirado';
        } else if (accion === 'call') {
            let deuda = sala.apuestaMasAlta;
            if (jugador.fichas < deuda) deuda = jugador.fichas; 
            jugador.fichas -= deuda;
            sala.bote += deuda;
        } else if (accion === 'raise') {
            const nuevoMonto = parseInt(monto);
            if (nuevoMonto > jugador.fichas) return socket.emit('error_sala', { mensaje: 'No tienes suficientes fichas.' });
            jugador.fichas -= nuevoMonto;
            sala.bote += nuevoMonto;
            sala.apuestaMasAlta = nuevoMonto;
        }

        const jugadoresActivos = sala.jugadores.filter(j => j.estado === 'jugando');
        
        // Si todos se retiran y queda uno solo vivo
        if (jugadoresActivos.length === 1) {
            const ganadorMano = jugadoresActivos[0];
            ganadorMano.fichas += sala.bote;
            sala.bote = 0;
            sala.fase = 'showdown';
            chequearBancarrotas(sala);

            io.to(nombreSala).emit('actualizar_mesa', { jugadores: sala.jugadores, bote: sala.bote, turnoActualId: null });
            io.to(nombreSala).emit('showdown', { 
                mensaje: `¡Todos se retiraron! ${ganadorMano.nombre} se lleva el bote.`,
                finalTorneo: verificarGanadorTorneo(sala)
            });
            return;
        }

        // Cambio de fases normales
        if (sala.jugadoresQueActuaron >= jugadoresActivos.length) {
            if (sala.fase === 'pre-flop') {
                sala.fase = 'flop';
                sala.cartasComunitarias.push(sala.mazo.pop(), sala.mazo.pop(), sala.mazo.pop());
            } else if (sala.fase === 'flop') {
                sala.fase = 'turn';
                sala.cartasComunitarias.push(sala.mazo.pop());
            } else if (sala.fase === 'turn') {
                sala.fase = 'river';
                sala.cartasComunitarias.push(sala.mazo.pop());
            } else if (sala.fase === 'river') {
                sala.fase = 'showdown';
                
                // Evaluador simple
                let mejorRango = 0;
                let ganadores = [];
                
                jugadoresActivos.forEach(j => {
                    const manoCompleta = [...j.cartas, ...sala.cartasComunitarias];
                    j.evaluacion = evaluarMano(manoCompleta);
                    
                    if (j.evaluacion.rango > mejorRango) {
                        mejorRango = j.evaluacion.rango;
                        ganadores = [j];
                    } else if (j.evaluacion.rango === mejorRango) {
                        if (j.evaluacion.valorClave > ganadores[0].evaluacion.valorClave) {
                            ganadores = [j];
                        } else if (j.evaluacion.valorClave === ganadores[0].evaluacion.valorClave) {
                            ganadores.push(j); 
                        }
                    }
                });
                
                const premio = Math.floor(sala.bote / ganadores.length);
                let msjGanadores = [];
                ganadores.forEach(g => {
                    g.fichas += premio;
                    msjGanadores.push(`${g.nombre} (${g.evaluacion.nombre})`);
                });
                
                sala.bote = 0;
                chequearBancarrotas(sala);

                io.to(nombreSala).emit('actualizar_mesa', { jugadores: sala.jugadores, bote: sala.bote, turnoActualId: null });
                io.to(nombreSala).emit('showdown', { 
                    mensaje: `Ganador(es): ${msjGanadores.join(' y ')} ganando 🪙 ${premio}.`,
                    finalTorneo: verificarGanadorTorneo(sala)
                });
            }            

            if (sala.fase !== 'showdown') {
                sala.jugadoresQueActuaron = 0; 
                sala.turnoActual = encontrarSiguienteIndexRonda(sala, sala.dealerIndex);

                io.to(nombreSala).emit('mostrar_comunitarias', {
                    fase: sala.fase,
                    cartas: sala.cartasComunitarias,
                    bote: sala.bote
                });
            }
        }

        if (sala.fase !== 'showdown') {
            if (sala.jugadoresQueActuaron !== 0) {
                sala.turnoActual = encontrarSiguienteIndexRonda(sala, sala.turnoActual);
            }

            io.to(nombreSala).emit('actualizar_mesa', {
                jugadores: sala.jugadores,
                bote: sala.bote,
                turnoActualId: sala.jugadores[sala.turnoActual].id,
                ultimaAccion: `${jugador.nombre} hizo ${accion}`
            });
        }
    });

    // ==========================================
    // 6. CHAT
    // ==========================================
    socket.on('enviar_mensaje', (datos) => {
        const sala = salas[datos.nombreSala];
        if (!sala) return;
        const jugador = sala.jugadores.find(j => j.id === socket.id);
        if (jugador) {
            io.to(datos.nombreSala).emit('nuevo_mensaje', { autor: jugador.nombre, texto: datos.mensaje });
        }
    });

    socket.on('disconnect', () => {
        console.log(`🔴 Jugador desconectado.`);
    });
});

function iniciarNuevaMano(nombreSala) {
    const sala = salas[nombreSala];
    sala.mazo = crearMazo();
    sala.bote = 0;
    sala.valorCiegaGrande = 20;
    sala.valorCiegaChica = 10;
    sala.cartasComunitarias = [];
    sala.jugadoresQueActuaron = 0;
    sala.apuestaMasAlta = sala.valorCiegaGrande;
    sala.fase = 'pre-flop';

    sala.jugadores.forEach(j => {
        if (j.estado !== 'eliminado') {
            j.estado = 'jugando';
            j.cartas = [sala.mazo.pop(), sala.mazo.pop()];
            io.to(j.id).emit('recibir_cartas_privadas', j.cartas);
        } else {
            io.to(j.id).emit('recibir_cartas_privadas', []);
        }
    });

    let sbIndex = encontrarSiguienteIndexRonda(sala, sala.dealerIndex);
    let bbIndex = encontrarSiguienteIndexRonda(sala, sbIndex);

    const sbJugador = sala.jugadores[sbIndex];
    const bbJugador = sala.jugadores[bbIndex];

    if (sbJugador.fichas < sala.valorCiegaChica) { sala.bote += sbJugador.fichas; sbJugador.fichas = 0; }
    else { sbJugador.fichas -= sala.valorCiegaChica; sala.bote += sala.valorCiegaChica; }

    if (bbJugador.fichas < sala.valorCiegaGrande) { sala.bote += bbJugador.fichas; bbJugador.fichas = 0; }
    else { bbJugador.fichas -= sala.valorCiegaGrande; sala.bote += sala.valorCiegaGrande; }

    sala.turnoActual = encontrarSiguienteIndexRonda(sala, bbIndex);

    io.to(nombreSala).emit('partida_iniciada', { 
        mensaje: `♦️ Mano nueva. Dealer: ${sala.jugadores[sala.dealerIndex].nombre}.`,
        jugadores: sala.jugadores,
        bote: sala.bote,
        posiciones: { dealer: sala.dealerIndex, sb: sbIndex, bb: bbIndex }
    });

    io.to(nombreSala).emit('actualizar_turno', {
        jugadorId: sala.jugadores[sala.turnoActual].id
    });
}

function chequearBancarrotas(sala) {
    sala.jugadores.forEach(j => {
        if (j.fichas <= 0 && j.estado !== 'eliminado') {
            j.estado = 'eliminado';
        }
    });
}

function verificarGanadorTorneo(sala) {
    const vivos = sala.jugadores.filter(j => j.fichas > 0);
    if (vivos.length === 1) {
        sala.estado = 'finalizado';
        return vivos[0].nombre;
    }
    return null;
}

function encontrarSiguienteIndexRonda(sala, indexActual) {
    let aux = indexActual;
    do {
        aux = (aux + 1) % sala.jugadores.length;
    } while (sala.jugadores[aux].estado === 'retirado' || sala.jugadores[aux].estado === 'eliminado');
    return aux;
}

function unirJugadorASala(socket, nombreSala, password, nombreJugador) {
    const sala = salas[nombreSala];
    if (!sala) return socket.emit('error_sala', { mensaje: 'La sala no existe.' });
    if (sala.password !== password) return socket.emit('error_sala', { mensaje: 'Contraseña incorrecta.' });
    if (sala.jugadores.length >= 6) return socket.emit('error_sala', { mensaje: 'Mesa llena.' });
    if (sala.estado !== 'esperando') return socket.emit('error_sala', { mensaje: 'Partida ya en curso.' });

    socket.join(nombreSala);
    const nuevoJugador = {
        id: socket.id,
        nombre: nombreJugador,
        fichas: sala.saldoInicial,
        estado: 'esperando',
        esCreador: socket.id === sala.creadorId 
    };

    sala.jugadores.push(nuevoJugador);
    socket.emit('sala_unida', { nombreSala: nombreSala, misDatos: nuevoJugador });
    io.to(nombreSala).emit('actualizar_jugadores', sala.jugadores);
}

function evaluarMano(cartas) {
    const valoresNum = {'2':2, '3':3, '4':4, '5':5, '6':6, '7':7, '8':8, '9':9, '10':10, 'J':11, 'Q':12, 'K':13, 'A':14};
    let numeros = cartas.map(c => valoresNum[c.valor]).sort((a,b) => b - a);
    let palos = cartas.map(c => c.palo);

    let conteoPalos = {};
    palos.forEach(p => conteoPalos[p] = (conteoPalos[p] || 0) + 1);
    let paloColor = Object.keys(conteoPalos).find(p => conteoPalos[p] >= 5);

    let conteoValores = {};
    numeros.forEach(n => conteoValores[n] = (conteoValores[n] || 0) + 1);
    let grupos = { 4: [], 3: [], 2: [], 1: [] };
    for (let val in conteoValores) grupos[conteoValores[val]].push(parseInt(val));
    for (let f in grupos) grupos[f].sort((a,b) => b - a);

    let unicos = [...new Set(numeros)];
    if (unicos.includes(14)) unicos.push(1); 
    let escaleraMax = 0, consecutivos = 1;
    for (let i = 0; i < unicos.length - 1; i++) {
        if (unicos[i] - 1 === unicos[i+1]) {
            consecutivos++;
            if (consecutivos >= 5 && escaleraMax === 0) escaleraMax = unicos[i-3];
        } else { consecutivos = 1; }
    }

    if (escaleraMax > 0 && paloColor) return { rango: 9, nombre: "Escalera de Color", valorClave: escaleraMax };
    if (grupos[4].length > 0) return { rango: 8, nombre: "Póker", valorClave: grupos[4][0] };
    if (grupos[3].length > 0 && grupos[2].length > 0) return { rango: 7, nombre: "Full House", valorClave: grupos[3][0] };
    if (paloColor) return { rango: 6, nombre: "Color", valorClave: numeros[0] };
    if (escaleraMax > 0) return { rango: 5, nombre: "Escalera", valorClave: escaleraMax };
    if (grupos[3].length > 0) return { rango: 4, nombre: "Trío", valorClave: grupos[3][0] };
    if (grupos[2].length >= 2) return { rango: 3, nombre: "Doble Par", valorClave: grupos[2][0] };
    if (grupos[2].length === 1) return { rango: 2, nombre: "Par", valorClave: grupos[2][0] };
    return { rango: 1, nombre: "Carta Alta", valorClave: grupos[1][0] };
}

function crearMazo() {
    const palos = ['♥️', '♦️', '♣️', '♠️'];
    const valores = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
    let mazo = [];
    for (let palo of palos) {
        for (let valor of valores) mazo.push({ valor, palo });
    }
    for (let i = mazo.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [mazo[i], mazo[j]] = [mazo[j], mazo[i]];
    }
    return mazo;
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 Servidor en http://localhost:${PORT}`));