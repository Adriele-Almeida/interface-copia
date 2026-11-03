# Postagem Iron Supply (v2)

Agenda de postagens da Iron Supply para Instagram: legenda, imagem do Drive, data e hora, status e fila em um só lugar.

Une e substitui o fluxo de dois apps anteriores:
- **iron-supply-programacao**: agenda, status, fila e calendário salvos no Supabase.
- **legendas-iron-supply**: copiar a legenda e abrir a imagem no Drive.

## O que tem
- **Agenda**: faixa da semana no celular e calendário do mês no computador, com as postagens do dia em cards.
- **Fila**: as 29 peças na ordem da fila, com busca por produto, filtro Post/Story, lista ou grade (com ajuste de colunas) e botões Subir/Descer.
- **Detalhe da peça**: imagem, Baixar imagem, Abrir no Drive, troca entre as versões da legenda, "última legenda usada", Copiar legenda; nos stories, Copiar link e Copiar nome do adesivo do WhatsApp; data e hora; Agendar ou Voltar para rascunho; link de card avulso (`/?card=<id>`).
- **Status**: Rascunho, Agendado e Publicado (vira Publicado sozinho quando a hora passa).
- **Indicador de salvamento**: Salvo, Salvando ou "Sem conexão: salvo neste aparelho".

## Dados
- Catálogo (produtos, legendas e imagens do Drive): `src/catalog.json`, cópia do app iron-supply-programacao.
- Programação, fila e última legenda: mesmas tabelas do Supabase do app original (`programacao_iron_supply`, `fila_iron_supply`, `ultima_legenda_iron_supply`), com a mesma chave publicável. Também fica uma cópia no navegador.
- Diferença: só grava quando algo muda, e grava só a peça alterada. O original regravava todas as linhas a cada abertura.

## Rodar
```
npm install
npm run dev      # desenvolvimento
npm run build    # gera dist/
```

## Testes
`python3 tests/e2e.py http://localhost:4173` (Playwright: computador, iPhone 13 e Pixel 7). As gravações no Supabase são interceptadas durante o teste, então nenhum dado é alterado.
