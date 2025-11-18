import { fileURLToPath } from 'url';
import { dirname } from 'path';
import * as path from 'path'; 
import fs from 'fs/promises';
import express from "express";
import cors from "cors";
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ws = require('ws'); 
import fetch from "node-fetch";
import 'dotenv/config'; 

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const PORT = 3000;
const DB_FILE = path.join(__dirname, 'db.json');
const KR_STOCKS_DATA_FILE = path.join(__dirname, 'kr_stocks_data.json'); 

const FINNHUB_TOKEN = process.env.FINNHUB_TOKEN;
const SYMBOLS = ["AAPL", "TSLA", "MSFT", "NVDA"]; 
const COMMISSION_RATE = 0.001;
const TAX_RATE = 0.22;

const KRW_USD_RATE = 1350; 
const INITIAL_USD_CASH = 100000;
const INITIAL_KRW_CASH = 10000000; 

if (!FINNHUB_TOKEN) {
  console.error("❌ FINNHUB_TOKEN이 설정되지 않았습니다. .env 파일을 확인하세요.");
  process.exit(1);
}

const PUBLIC_DIR = path.join(__dirname, 'public'); 

app.use(cors());
app.use(express.json());
app.use(express.static(PUBLIC_DIR)); 
app.get('/', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html'))); 
app.get('/login.html', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'login.html'))); 
app.get('/favicon.ico', (req, res) => res.status(204).end());


let krStocksData = []; 
let krStocksMap = {}; 

async function loadKrStocksData() {
    try {
        const data = await fs.readFile(KR_STOCKS_DATA_FILE, "utf8");
        krStocksData = JSON.parse(data);
        
        krStocksMap = krStocksData.reduce((map, item) => {
            map[item.symbol] = item;
            map[item.name.toUpperCase()] = item;
            return map;
        }, {});
        
        console.log(`🇰🇷 한국 주식 ${krStocksData.length}개 종목 정보 로드 완료`);
    } catch (e) {
        console.error("❌ kr_stocks_data.json 로드 실패:", e.message);
        krStocksData = [
            { symbol: "005930.KS", name: "삼성전자", market: "KS" },
            { symbol: "000660.KS", name: "SK하이닉스", market: "KS" },
            { symbol: "035420.KQ", name: "NAVER", market: "KQ" }
        ];
        krStocksMap = krStocksData.reduce((map, item) => {
            map[item.symbol] = item;
            map[item.name.toUpperCase()] = item;
            return map;
        }, {});
    }
}


async function readDb() {
  try {
    const data = await fs.readFile(DB_FILE, "utf8");
    if (data.trim() === '') throw new SyntaxError("DB 파일이 비어 있습니다."); 
    const db = JSON.parse(data);
    if (!db.users) db.users = {};
    
    const initialAssetsUSD = INITIAL_USD_CASH + (INITIAL_KRW_CASH / KRW_USD_RATE);

    for (const userId in db.users) {
        if (db.users[userId].totalSettledPnl === undefined) {
             db.users[userId].totalSettledPnl = 0; 
        }
        if (db.users[userId].dailySettledPnlSnapshot === undefined || !Array.isArray(db.users[userId].dailySettledPnlSnapshot)) {
             db.users[userId].dailySettledPnlSnapshot = [{ date: new Date().toISOString().split('T')[0], settledPnl: 0, assets: initialAssetsUSD }];
        }
    }
    
    return db;
  } catch (e) {
    if (e.code === 'ENOENT' || e instanceof SyntaxError) {
        console.log("DB 파일 초기화 또는 재생성"); 
        const init = { users: {} };
        const initialAssetsUSD = INITIAL_USD_CASH + (INITIAL_KRW_CASH / KRW_USD_RATE);
        
        init.users['user1'] = {
            username: 'user1',
            password: '123',
            usdCash: INITIAL_USD_CASH,
            krwCash: INITIAL_KRW_CASH,
            usdInitialInvestment: INITIAL_USD_CASH,
            krwInitialInvestment: INITIAL_KRW_CASH,
            portfolio: [],
            transactions: [],
            watchlist: ["AAPL", "TSLA", "005930.KS"],
            totalSettledPnl: 0, 
            dailySettledPnlSnapshot: [{ date: new Date().toISOString().split('T')[0], settledPnl: 0, assets: initialAssetsUSD }],
            lastUpdated: new Date().toISOString()
        };
        await writeDb(init);
        return init;
    }
    throw e;
  }
}

async function writeDb(data) {
  await fs.writeFile(DB_FILE, JSON.stringify(data, null, 2), "utf8");
}


function takeDailySnapshot(userData, currentTotalAssets) {
    const today = new Date().toISOString().split('T')[0];
    let latestSnapshot = userData.dailySettledPnlSnapshot[userData.dailySettledPnlSnapshot.length - 1];

    if (latestSnapshot.date !== today) {
        userData.dailySettledPnlSnapshot.push({
            date: today,
            settledPnl: userData.totalSettledPnl,
            assets: currentTotalAssets
        });
        return true; 
    }
    latestSnapshot.settledPnl = userData.totalSettledPnl;
    latestSnapshot.assets = currentTotalAssets;
    return false;
}

function calculateTodayPnl(userData) {
    const today = new Date().toISOString().split('T')[0];
    
    let startOfTodaySettledPnl = 0;
    
    let todaySnapshotIndex = userData.dailySettledPnlSnapshot.findIndex(s => s.date === today);

    if (todaySnapshotIndex > 0) {
        startOfTodaySettledPnl = userData.dailySettledPnlSnapshot[todaySnapshotIndex - 1].settledPnl;
    } else if (todaySnapshotIndex === 0 && userData.dailySettledPnlSnapshot.length > 1) {
        startOfTodaySettledPnl = userData.dailySettledPnlSnapshot[userData.dailySettledPnlSnapshot.length - 2].settledPnl;
    }
    
    const todaySettledPnl = userData.totalSettledPnl - startOfTodaySettledPnl;
    
    const initialInvestmentUSD = (userData.usdInitialInvestment || 0) + ((userData.krwInitialInvestment || 0) / KRW_USD_RATE);
    
    if (initialInvestmentUSD === 0) return 0;
    
    const todayPLRate = (todaySettledPnl / initialInvestmentUSD) * 100;

    if (isNaN(todayPLRate)) return 0;
    return todayPLRate;
}

function isKoreanStock(symbol) {
    return symbol && symbol.length >= 7 && (symbol.endsWith('.KS') || symbol.endsWith('.KQ'));
}

function formatCurrency(v, currency) {
    const symbol = currency === 'USD' ? '$' : '₩';
    return symbol + Number(v).toLocaleString(undefined, {minimumFractionDigits: currency === 'USD' ? 2 : 0, maximumFractionDigits: currency === 'USD' ? 2 : 0});
}

let currentPrices = {}; 
let finnhubSocket = null; 
let subscribedSymbols = new Set(SYMBOLS.filter(s => !isKoreanStock(s))); 
let wsClients = new Set(); 


function subscribeToSymbol(symbol) {
  if (isKoreanStock(symbol)) return;
  if (finnhubSocket && finnhubSocket.readyState === ws.OPEN && !subscribedSymbols.has(symbol)) {
    finnhubSocket.send(JSON.stringify({ type: "subscribe", symbol }));
    subscribedSymbols.add(symbol);
    console.log(`📡 Finnhub: ${symbol} 구독 완료`);
  }
}

function unsubscribeFromSymbol(symbol) {
    if (isKoreanStock(symbol)) return;
    if (finnhubSocket && finnhubSocket.readyState === ws.OPEN && subscribedSymbols.has(symbol)) {
        finnhubSocket.send(JSON.stringify({ type: "unsubscribe", symbol }));
        subscribedSymbols.delete(symbol);
    }
}

async function fetchQuote(symbol) {
    const isKr = isKoreanStock(symbol);
    
    let finalSymbol = symbol;
    if (isKr) {
        const [code, market] = symbol.split('.');
        finalSymbol = code.padStart(6, '0') + '.' + market;
    }

    if (isKr) {
        try {
            const url = `https://query1.finance.yahoo.com/v8/finance/chart/${finalSymbol}?interval=1d&range=1d`;
            const response = await fetch(url);
            const data = await response.json();
            const price = data.chart?.result?.[0]?.indicators?.quote?.[0]?.close?.[0]; 
            
            if (price > 0) {
                currentPrices[symbol] = price; 
                return price;
            } else {
                 const historyUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${finalSymbol}?interval=1d&range=5d`;
                 const historyResponse = await fetch(historyUrl);
                 const historyData = await historyResponse.json();
                 const closes = historyData.chart?.result?.[0]?.indicators?.quote?.[0]?.close;

                 if (closes && closes.length > 0) {
                    for (let i = closes.length - 1; i >= 0; i--) {
                        if (closes[i] > 0) {
                            currentPrices[symbol] = closes[i];
                            return closes[i]; 
                        }
                    }
                 }
            }
        } catch (e) {
            console.error(`[QUOTE ERROR] ${symbol} Yahoo fetch failed:`, e.message);
        }
        return 0; 
    }

    try {
        const url = `https://finnhub.io/api/v1/quote?symbol=${symbol}&token=${FINNHUB_TOKEN}`;
        const response = await fetch(url);
        const data = await response.json();
        
        if (data && data.c > 0) {
            currentPrices[symbol] = data.c; 
            return data.c;
        }
    } catch (e) { 
        console.error(`[QUOTE ERROR] ${symbol} Finnhub fetch failed:`, e.message);
    }
    return 0;
}

async function fetchCompanyProfile(symbol) {
    if (isKoreanStock(symbol)) {
        return krStocksMap[symbol]?.name || symbol;
    }
    
    try {
        const url = `https://finnhub.io/api/v1/stock/profile2?symbol=${symbol}&token=${FINNHUB_TOKEN}`;
        const response = await fetch(url);
        const data = await response.json();
        return data.name || symbol;
    } catch (e) {
        return symbol;
    }
}

async function fetchInitialPrices(symbolsToFetch) {
  for (const symbol of symbolsToFetch) {
    if (currentPrices[symbol] && currentPrices[symbol] > 0) continue; 
    await fetchQuote(symbol);
  }
}

async function searchUSStock(query) {
    try {
        const url = `https://finnhub.io/api/v1/search?q=${query}&token=${FINNHUB_TOKEN}`;
        const response = await fetch(url);
        const data = await response.json();
        
        if (data.result && data.result.length > 0) {
            const usStock = data.result.find(item => item.type === 'Common Stock' && item.displaySymbol && !item.displaySymbol.includes('.') && item.currency === 'USD') || 
                            data.result.find(item => item.type === 'ETF' && item.displaySymbol && !item.displaySymbol.includes('.') && item.currency === 'USD') ||
                            data.result[0];

            if (usStock) {
                const profile = await fetchCompanyProfile(usStock.symbol); 
                const price = await fetchQuote(usStock.symbol);
                
                return {
                    success: true,
                    symbol: usStock.symbol,
                    name: profile, 
                    price: price,
                    currency: 'USD'
                };
            }
        }
    } catch (e) {
        console.error(`[SEARCH ERROR] Finnhub search failed for ${query}:`, e.message);
    }
    return null; 
}


async function startServer() {
  await loadKrStocksData(); 
    
  const db = await readDb(); 
  
  const allWatchlists = Object.values(db.users).flatMap(u => u.watchlist || []);
  const allSymbols = [...new Set([...SYMBOLS, ...allWatchlists])];
  const usSymbols = allSymbols.filter(s => !isKoreanStock(s));
  
  console.log("⏳ 초기 시세 데이터 가져오는 중...");
  await fetchInitialPrices(allSymbols); 
  
  finnhubSocket = new ws(`wss://ws.finnhub.io?token=${FINNHUB_TOKEN}`);
  
  const server = app.listen(PORT, () => console.log(`✅ 서버 실행 중: http://localhost:${PORT}`));
  const wss = new ws.Server({ server });
  
  wss.on('connection', (wsClient) => {
    wsClients.add(wsClient);
    wsClient.on('close', () => wsClients.delete(wsClient));
  });

  finnhubSocket.on("open", () => {
    console.log('📡 Finnhub WebSocket 연결됨');
    usSymbols.forEach(symbol => { 
         finnhubSocket.send(JSON.stringify({ type: "subscribe", symbol }));
         subscribedSymbols.add(symbol);
    });
  });

  finnhubSocket.on("message", (data) => {
    const message = JSON.parse(data);
    if (message.type === 'trade' && message.data) {
        message.data.forEach(trade => {
            const symbol = trade.s;
            const price = trade.p;
            if (symbol && price > 0) {
                currentPrices[symbol] = price; 
                
                wsClients.forEach(client => {
                    if (client.readyState === ws.OPEN) {
                        client.send(JSON.stringify({ symbol, price }));
                    }
                });
            }
        });
    }
  });

  finnhubSocket.on("error", (err) => { console.error('Finnhub WS error', err); });
  
  setInterval(() => { 
    fetchInitialPrices(Array.from(subscribedSymbols));
    
    const allUserSymbols = Array.from(new Set(Object.values(db.users).flatMap(u => u.watchlist || [])));
    const krSymbolsToFetch = allUserSymbols.filter(s => isKoreanStock(s));
    fetchInitialPrices(krSymbolsToFetch);
  }, 5 * 60 * 1000);
}

startServer();


async function getUserData(userId, res) {
    const db = await readDb();
    const userData = db.users[userId];
    if (!userData) {
        res.status(401).json({ success: false, message: "유효하지 않은 사용자입니다." });
        return null; 
    }
    return { db, userData }; 
}


app.post("/api/register", async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ success: false, message: "사용자 이름과 비밀번호를 입력하세요." });

    const db = await readDb();
    const userId = username.toLowerCase();
    
    if (db.users[userId]) return res.status(409).json({ success: false, message: "이미 존재하는 사용자 이름입니다." });
    
    const initialAssetsUSD = INITIAL_USD_CASH + (INITIAL_KRW_CASH / KRW_USD_RATE);

    db.users[userId] = {
        username: username,
        password: password, 
        usdCash: INITIAL_USD_CASH,
        krwCash: INITIAL_KRW_CASH,
        usdInitialInvestment: INITIAL_USD_CASH,
        krwInitialInvestment: INITIAL_KRW_CASH,
        portfolio: [],
        transactions: [],
        watchlist: ["AAPL", "TSLA", "005930.KS"],
        totalSettledPnl: 0, 
        dailySettledPnlSnapshot: [{ date: new Date().toISOString().split('T')[0], settledPnl: 0, assets: initialAssetsUSD }],
        lastUpdated: new Date().toISOString()
    };
    await writeDb(db);

    res.json({ success: true, message: "회원가입 완료. 로그인해주세요.", userId });
});


app.post("/api/login", async (req, res) => {
    const { username, password } = req.body;
    const db = await readDb(); 
    const userId = username.toLowerCase(); 
    const userData = db.users[userId];

    if (!userData || userData.password !== password) {
        return res.status(401).json({ success: false, message: "사용자 이름 또는 비밀번호가 잘못되었습니다." });
    }
    
    res.json({ success: true, message: "로그인 성공", userId, username: userData.username });
});


app.get("/api/ranking", async (req, res) => {
    const db = await readDb();
    const allUsers = Object.values(db.users);
    
    const rankingDataPromises = allUsers.map(async (user) => {
        
        const initialInvestmentUSD = (user.usdInitialInvestment || 0) + ((user.krwInitialInvestment || 0) / KRW_USD_RATE);
        const totalSettledPnlUSD = user.totalSettledPnl || 0; 
        
        const overallPLRate = (totalSettledPnlUSD / initialInvestmentUSD) * 100;
        
        const tempUser = { 
            ...user, 
            totalSettledPnl: totalSettledPnlUSD, 
            dailySettledPnlSnapshot: user.dailySettledPnlSnapshot || [{ date: new Date().toISOString().split('T')[0], settledPnl: 0 }]
        };
        const todayPLRate = calculateTodayPnl(tempUser); 

        return {
            username: user.username,
            overallProfitLossRate: overallPLRate,
            todayProfitLossRate: todayPLRate,
        };
    });
    
    const calculatedRankings = await Promise.all(rankingDataPromises);
    const overallRank = [...calculatedRankings].sort((a, b) => b.overallProfitLossRate - a.overallProfitLossRate);
    const todayRank = [...calculatedRankings].sort((a, b) => b.todayProfitLossRate - a.todayProfitLossRate);

    res.json({ overall: overallRank, today: todayRank });
});


app.get("/api/lookup/:query", async (req, res) => {
    console.log(`[LOOKUP DEBUG] Raw Query: ${req.params.query}`); 

    const query = req.params.query.trim();
    const queryUpper = query.toUpperCase();
    let symbolToFetch = queryUpper;
    let companyName = query;
    let currency = 'USD';
    let krEntry = null;
    
    krEntry = krStocksMap[queryUpper] || 
              krStocksData.find(item => item.name.toUpperCase() === queryUpper) || 
              krStocksData.find(item => item.name.toUpperCase().includes(queryUpper)) || 
              krStocksData.find(item => item.symbol.includes(queryUpper));
              
    if (!krEntry && /^\d{6}$/.test(query)) {
        krEntry = krStocksMap[query + '.KS'] || krStocksMap[query + '.KQ'];
    }
    if (!krEntry && /^\d{1,5}$/.test(query)) {
        const paddedCode = query.padStart(6, '0');
        krEntry = krStocksMap[paddedCode + '.KS'] || krStocksMap[paddedCode + '.KQ'];
    }

    if (krEntry) {
        symbolToFetch = krEntry.symbol; 
        companyName = krEntry.name;
        currency = 'KRW';
    } 
    else {
        console.log(`[LOOKUP DEBUG] KR search failed for ${query}. Trying US search.`); 

        const usResult = await searchUSStock(query);
        if (usResult && usResult.success) {
            return res.json(usResult); 
        }
        
        symbolToFetch = queryUpper;
        companyName = await fetchCompanyProfile(symbolToFetch); 
        currency = 'USD';
    }
    
    const price = await fetchQuote(symbolToFetch); 
    
    console.log(`[LOOKUP DEBUG] Fetched Symbol: ${symbolToFetch}, Name: ${companyName}, Price: ${price}, Currency: ${currency}`); 


    if (!price || price === 0) {
        console.warn(`[LOOKUP FAIL] ${symbolToFetch} price is 0 or unavailable. Returning 404.`);
        return res.status(404).json({ success: false, message: `${query} 종목을 찾을 수 없거나 시세 데이터가 없습니다. (코드: ${symbolToFetch})` });
    }
    
    res.json({ success: true, symbol: symbolToFetch, name: companyName, price, currency });
});


app.get("/api/watchlist", async (req, res) => {
    const userId = req.query.userId;
    if (!userId) return res.status(400).json({ success: false, message: "사용자 ID가 필요합니다." });
    
    const result = await getUserData(userId, res);
    if (!result) return;
    const { userData } = result;

    const watchlistData = (userData.watchlist || []).map(symbol => {
        const curPrice = currentPrices[symbol] || 0;
        const currency = isKoreanStock(symbol) ? 'KRW' : 'USD';
        return { symbol, currentPrice: curPrice, currency };
    });
    res.json(watchlistData);
});

app.post("/api/watchlist/add", async (req, res) => {
    const { symbol, userId } = req.body;
    if (!userId) return res.status(400).json({ success: false, message: "사용자 ID가 필요합니다." });
    if (!symbol) return res.status(400).json({ success: false, message: "심볼을 입력하세요." });

    const result = await getUserData(userId, res);
    if (!result) return;
    const { db, userData } = result;
    
    if ((userData.watchlist || []).includes(symbol)) {
        return res.json({ success: true, message: `${symbol}은 이미 관심 종목에 있습니다.` });
    }

    userData.watchlist = userData.watchlist || [];
    userData.watchlist.push(symbol);
    await writeDb(db);
    
    subscribeToSymbol(symbol); 
    fetchQuote(symbol); 
    
    res.json({ success: true, message: `${symbol}이 관심 종목에 추가되었습니다.`, symbol });
});

app.post("/api/watchlist/remove", async (req, res) => {
    const { symbol, userId } = req.body;
    if (!userId) return res.status(400).json({ success: false, message: "사용자 ID가 필요합니다." });
    if (!symbol) return res.status(400).json({ success: false, message: "심볼을 입력하세요." });

    const result = await getUserData(userId, res);
    if (!result) return;
    const { db, userData } = result;
    
    userData.watchlist = (userData.watchlist || []).filter(s => s !== symbol);
    await writeDb(db);
    
    unsubscribeFromSymbol(symbol); 

    res.json({ success: true, message: `${symbol}이 관심 종목에서 제거되었습니다.`, symbol });
});


app.get("/api/portfolio", async (req, res) => {
  const userId = req.query.userId;
  if (!userId) return res.status(400).json({ success: false, message: "사용자 ID가 필요합니다." });
  
  const result = await getUserData(userId, res);
  if (!result) return;
  const { db, userData } = result;

  let totalUSDValue = 0;
  let totalKRWValue = 0;
  let totalInvestmentCostUSD = 0;
  
  const portfolioSymbols = userData.portfolio.map(p => p.symbol);
  await fetchInitialPrices(portfolioSymbols);

  const updatedPortfolio = (userData.portfolio || []).map(item => {
    const isKr = isKoreanStock(item.symbol);
    const curPrice = currentPrices[item.symbol] || item.averagePrice; 
    const currency = isKr ? 'KRW' : 'USD';
    
    const marketValue = item.quantity * curPrice;
    
    const cost = item.quantity * item.averagePrice;
    if (isKr) {
        totalKRWValue += marketValue;
        totalInvestmentCostUSD += cost / KRW_USD_RATE;
    } else {
        totalUSDValue += marketValue;
        totalInvestmentCostUSD += cost;
    }
    
    const profitLoss = marketValue - cost;
    const profitLossRate = ((profitLoss / cost) * 100) || 0;
    
    return {
      ...item,
      currentPrice: curPrice,
      marketValue,
      profitLoss,
      profitLossRate,
      currency
    };
  }).filter(p => p.quantity > 0); 

  const krwAssetInUSD = (userData.krwCash || 0) / KRW_USD_RATE;
  
  const totalAssets = (userData.usdCash || 0) + krwAssetInUSD + totalInvestmentCostUSD + (userData.totalSettledPnl || 0);
  
  const initialInvestmentUSD = (userData.usdInitialInvestment || 0) + ((userData.krwInitialInvestment || 0) / KRW_USD_RATE);
  const overallPLRate = (userData.totalSettledPnl / initialInvestmentUSD) * 100;
  
  const todayPLRate = calculateTodayPnl(userData); 
  
  const currentTotalMarketAssets = (userData.usdCash || 0) + krwAssetInUSD + (totalUSDValue + totalKRWValue / KRW_USD_RATE);
  const needsWrite = takeDailySnapshot(userData, currentTotalMarketAssets);
  if (needsWrite) {
      await writeDb(db);
  }

  res.json({
    user: {
      ...userData,
      totalAssets: totalAssets, 
      overallProfitLossRate: overallPLRate, 
      todayProfitLossRate: todayPLRate, 
      usdCash: userData.usdCash || 0,
      krwCash: userData.krwCash || 0,
    },
    portfolio: updatedPortfolio,
    transactions: (userData.transactions || []).slice(-20).reverse(),
    dailySnapshot: userData.dailySettledPnlSnapshot 
  });
});


app.post("/api/buy", async (req, res) => {
  const { symbol, quantity, userId } = req.body;
  if (!userId) return res.status(400).json({ success: false, message: "사용자 ID가 필요합니다." });
  const amount = parseInt(quantity);
  
  await fetchQuote(symbol); 
  let price = currentPrices[symbol]; 
  
  if (!symbol || !amount || amount <= 0) return res.status(400).json({ success: false, message: "잘못된 요청" });
  
  if (!price || price <= 0) {
      console.error(`[BUY-FAIL] ${symbol} Transaction blocked: Price is 0 or unavailable. Current Price: ${price}`);
      return res.status(400).json({ success: false, message: `${symbol} 시세를 불러올 수 없습니다. 거래가 불가능합니다.` });
  }

  const result = await getUserData(userId, res);
  if (!result) return;
  const { db, userData } = result;
  
  const isKr = isKoreanStock(symbol);
  const gross = price * amount;
  const commission = gross * COMMISSION_RATE;
  const totalCost = gross + commission;
  const currency = isKr ? 'KRW' : 'USD';
  const cashField = isKr ? 'krwCash' : 'usdCash';
  
  console.log(`[BUY-LOG] ${symbol} Buy Check: Cost ${formatCurrency(totalCost, currency)}, Cash ${formatCurrency(userData[cashField], currency)}`);
  
  if (userData[cashField] < totalCost) return res.status(400).json({ success: false, message: `${currency} 현금이 부족합니다. ${formatCurrency(totalCost - userData[cashField], currency)} 부족합니다.` });

  let existingHolding = userData.portfolio.find(p => p.symbol === symbol);
  const newTransaction = { 
      symbol, 
      type: 'BUY', 
      quantity: amount, 
      price, 
      commission, 
      tax: 0, 
      currency,
      timestamp: new Date().toISOString() 
  };

  if (existingHolding) {
      const oldTotalCost = existingHolding.quantity * existingHolding.averagePrice;
      const newTotalCost = price * amount;
      existingHolding.averagePrice = (oldTotalCost + newTotalCost) / (existingHolding.quantity + amount);
      existingHolding.quantity += amount;
  } else {
      userData.portfolio.push({
          symbol,
          quantity: amount,
          averagePrice: price,
      });
      subscribeToSymbol(symbol); 
  }

  userData[cashField] -= totalCost; 

  userData.transactions.push(newTransaction);
  userData.lastUpdated = new Date().toISOString(); 

  await writeDb(db);
  res.json({ success: true, message: `${symbol} ${amount}주 매수 완료` });
});

app.post("/api/sell", async (req, res) => {
  const { symbol, quantity, userId } = req.body;
  if (!userId) return res.status(400).json({ success: false, message: "사용자 ID가 필요합니다." });
  const amount = parseInt(quantity);
  
  await fetchQuote(symbol); 
  let price = currentPrices[symbol]; 
  
  if (!symbol || !amount || amount <= 0) return res.status(400).json({ success: false, message: "잘못된 요청" });
  
  if (!price || price <= 0) {
      console.error(`[SELL-FAIL] ${symbol} Transaction blocked: Price is 0 or unavailable. Current Price: ${price}`);
      return res.status(400).json({ success: false, message: `${symbol} 시세를 불러올 수 없습니다. 거래가 불가능합니다.` });
  }

  const result = await getUserData(userId, res);
  if (!result) return;
  const { db, userData } = result;

  const holdingIndex = userData.portfolio.findIndex(p => p.symbol === symbol);
  if (holdingIndex === -1 || userData.portfolio[holdingIndex].quantity < amount) {
      return res.status(400).json({ success: false, message: `${symbol} 보유 수량(${userData.portfolio[holdingIndex]?.quantity || 0}주)이 부족합니다.` });
  }

  const holding = userData.portfolio[holdingIndex];
  const isKr = isKoreanStock(symbol);
  const currency = isKr ? 'KRW' : 'USD';
  const cashField = isKr ? 'krwCash' : 'usdCash';

  const gross = price * amount;
  const commission = gross * COMMISSION_RATE;
  const realizedPnl = (price - holding.averagePrice) * amount; 
  const tax = realizedPnl > 0 ? realizedPnl * TAX_RATE : 0;
  const netProceeds = gross - commission - tax;

  const newTransaction = { 
      symbol, 
      type: 'SELL', 
      quantity: amount, 
      price, 
      commission, 
      tax, 
      currency,
      timestamp: new Date().toISOString(),
      realizedPnl: realizedPnl - tax - commission 
  };

  let realizedPnlUSD = 0;
  if (isKr) {
      realizedPnlUSD = (realizedPnl - tax - commission) / KRW_USD_RATE;
  } else {
      realizedPnlUSD = realizedPnl - tax - commission;
  }
  userData.totalSettledPnl = (userData.totalSettledPnl || 0) + realizedPnlUSD;
  
  holding.quantity -= amount;
  if (holding.quantity === 0) {
      userData.portfolio.splice(holdingIndex, 1);
      unsubscribeFromSymbol(symbol); 
  } 

  userData[cashField] += netProceeds;

  userData.transactions.push(newTransaction);
  userData.lastUpdated = new Date().toISOString(); 

  const updatedPortfolio = userData.portfolio.map(item => ({
    ...item,
    currentPrice: currentPrices[item.symbol] || item.averagePrice, 
    currency: isKoreanStock(item.symbol) ? 'KRW' : 'USD'
  }));

  const krwAssetInUSD = userData.krwCash / KRW_USD_RATE;
  let currentTotalMarketAssets = userData.usdCash + krwAssetInUSD;
  updatedPortfolio.forEach(item => {
      const marketValue = item.quantity * item.currentPrice;
      if (isKoreanStock(item.symbol)) {
          currentTotalMarketAssets += marketValue / KRW_USD_RATE;
      } else {
          currentTotalMarketAssets += marketValue;
      }
  });

  takeDailySnapshot(userData, currentTotalMarketAssets);

  await writeDb(db);
  res.json({ success: true, message: `${symbol} ${amount}주 매도 완료` });
});


app.get("/api/history/:symbol", async (req, res) => { 
  const symbol = req.params.symbol.toUpperCase();
  try {
    let finalSymbol = symbol;
    if (isKoreanStock(symbol)) {
        const [code, market] = symbol.split('.');
        if (code.length < 6) {
            finalSymbol = code.padStart(6, '0') + '.' + market;
        }
    }
    
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${finalSymbol}?interval=1d&range=5d`; 
    const response = await fetch(url);
    const data = await response.json();

    const result = data.chart?.result?.[0];
    if (!result || !result.timestamp) return res.status(404).json({ s: "no_data", message: "데이터 없음" });

    const timestamps = result.timestamp.map(t => new Date(t * 1000).toISOString().split("T")[0]);
    const { open, high, low, close } = result.indicators.quote[0];

    res.json({ s: "ok", t: timestamps, o: open, h: high, l: low, c: close });
  } catch (err) {
    console.error("❌ Yahoo Data Error (history):", err.message);
    res.status(500).json({ s: "error", message: "Yahoo Finance 오류" });
  }
});


app.get("/api/today_history/:symbol", async (req, res) => {
    const symbol = req.params.symbol.toUpperCase();
    try {
      let finalSymbol = symbol;
      if (isKoreanStock(symbol)) {
          const [code, market] = symbol.split('.');
          if (code.length < 6) {
              finalSymbol = code.padStart(6, '0') + '.' + market;
          }
      }
      
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${finalSymbol}?interval=1m&range=1d`; 
      const response = await fetch(url);
      const data = await response.json();
  
      const result = data.chart?.result?.[0];
      const quote = result?.indicators?.quote?.[0];
      
      if (
          !result || 
          !result.timestamp || result.timestamp.length === 0 || 
          !quote || 
          !quote.close || quote.close.filter(c => c > 0).length === 0
        ) {
           console.warn(`[CHART FAIL] No valid 1m data found for ${symbol}.`);
           return res.status(404).json({ s: "no_data", message: "오늘자 1분봉 차트 데이터 없음" });
      }
  
      const timestamps = result.timestamp.map(t => new Date(t * 1000).toISOString());
      const { open, high, low, close } = quote;
  
      res.json({ s: "ok", t: timestamps, o: open, h: high, l: low, c: close });
    } catch (err) {
      console.error("❌ Yahoo Data Error (today_history):", err.message);
      res.status(500).json({ s: "error", message: "Yahoo Finance 오류" });
    }
  });